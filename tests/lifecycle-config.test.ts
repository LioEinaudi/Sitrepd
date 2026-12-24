import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { executable, freePort, getHealth, stopDaemon, TestClient } from './backend.js';

const exec = promisify(execFile);
const read = (path: string) => readFileSync(path, 'utf8');
const json = (path: string) => JSON.parse(read(path));
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const bundled = read('skills/agent-report/SKILL.md');
const skill = (root: string, dir = '.agents') => join(root, dir, 'skills/agent-report/SKILL.md');
const ids = (dir: string) => existsSync(dir) ? readdirSync(dir).sort() : [];
const conflict = /conflict|冲突|--force/i;

async function fixture(t: TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'sitrepd lifecycle-')));
  const root = join(home, 'workspace');
  mkdirSync(root);
  const dataDir = join(home, 'data');
  const port = await freePort();
  const client = new TestClient({ port, dataDir });
  const endpoint = ['--port', String(port), '--data-dir', dataDir];
  const options = { cwd: root, timeout: 30000, windowsHide: true,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
      TEMP: home, TMP: home, TMPDIR: home, SITREPD_DATA_DIR: dataDir, SITREPD_PORT: String(port) } };
  t.after(async () => {
    if (existsSync(join(dataDir, 'daemon.json'))) await stopDaemon(client.endpoint);
    rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  });
  const git = (...args: string[]) => exec('git', args, options);
  const cli = async (...args: string[]) => (await exec(executable, args, options)).stdout;
  const install = (...args: string[]) => cli('install-skill', '--project', '.', ...args);
  const state = join(root, '.sitrepd');
  return { home, root, cli, install, git, dataDir, endpoint, client, state,
    agents: join(root, 'AGENTS.md'), claude: join(root, 'CLAUDE.md'), hooks: join(root, '.codex/hooks.json'),
    config: join(state, 'config.json'), pointer: join(state, 'current.json'),
    backups: join(state, 'backups'), managed: join(state, 'managed.json') };
}

function snapshot(backups: string, operation: string) {
  const matches = ids(backups).filter(id => json(join(backups, id, 'manifest.json')).operation === operation);
  assert.ok(matches.length, 'no backup for ' + operation);
  const id = matches.at(-1)!;
  const dir = join(backups, id);
  const path = join(dir, 'manifest.json');
  const manifest = json(path);
  assert.equal(manifest.id, id);
  assert.ok(manifest.timestamp);
  return { id, dir, path, manifest };
}

// The fence hash excludes its external line ending. Skill hashes include the final newline.
const previousVersions = {
  'v0.5.1': ['92baf411a4e4f8fc97cbac788adf772eec89002834595db823c729bf36a069a4',
    '2af1acd1b712d3f099c8c16949ebdaa53750375be5b9da0c86768428b3df36fe'],
  'pre-rollover': ['6acb07da7a934636fd099bd7965255c389ab2882d1aac96744a6ada36b283259',
    'b24452b381030bd3284e17af53540a58d80a72eec237007aed046ee1a16f74aa'],
};
function upgrade(version: keyof typeof previousVersions, managedInstall: boolean, eol: string, bom = '') {
  const op = managedInstall ? 'enable' : 'init';
  const format = (bom ? 'BOM+' : '') + (eol === '\n' ? 'LF' : 'CRLF');
  test(`${version} ${managedInstall ? 'managed' : 'unmanaged'} ${format} ${op} and Skill upgrades round-trip exactly`, async t => {
    const { root, cli, install, agents, managed, backups } = await fixture(t);
    const block = read(`tests/fixtures/${version}-block.txt`).replaceAll('\r\n', '\n').trimEnd();
    const bundle = read(`tests/fixtures/${version}-skill.txt`).replaceAll('\r\n', '\n');
    assert.deepEqual([sha256(block), sha256(bundle)], previousVersions[version]);
    const prefix = '\uFEFF# Local' + eol + eol, suffix = eol + 'Keep this  ';
    const old = prefix + block.replaceAll('\n', eol) + suffix;
    const prior = bom + bundle.replaceAll('\n', eol);
    const file = skill(root);
    const update = (...flags: string[]) => cli(op, '--generic', ...flags);
    if (managedInstall) {
      // Create a private manifest using the native writer before seeding the old ownership records.
      await update();
      writeFileSync(managed, JSON.stringify({
        'AGENTS.md': sha256(block), '.agents/skills/agent-report/SKILL.md': sha256(prior),
      }));
    }
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(agents, old);
    writeFileSync(file, prior);
    const before = ids(backups);
    const ownership = () => existsSync(managed) ? read(managed) : undefined;
    const original = ownership();
    assert.equal(original !== undefined, managedInstall);
    assert.match(await update('--dry-run'), /updated /);
    assert.match(await install('--generic', '--dry-run'), /updated /);
    assert.deepEqual(ids(backups), before);
    assert.deepEqual([read(agents), read(file), ownership()], [old, prior, original]);
    assert.match(await update(), /updated /);
    const fenceBackup = snapshot(backups, op).id;
    assert.match(await install('--generic'), /updated /);
    const skillBackup = snapshot(backups, 'install-skill').id;
    const upgraded = read(agents);
    assert.notEqual(upgraded, old);
    assert.ok(upgraded.startsWith(prefix) && upgraded.endsWith(suffix));
    assert.equal(upgraded, upgraded.replace(/\r?\n/g, eol));
    assert.equal(read(file), bom + bundled);
    assert.match(await update(), /up-to-date /);
    assert.match(await install('--generic'), /up-to-date /);
    assert.equal(ids(backups).length, before.length + 2);
    await cli('uninstall');
    assert.equal(read(agents), prefix + suffix);
    assert.ok(!existsSync(file) && !existsSync(managed));
    await cli('rollback', '--id', snapshot(backups, 'uninstall').id);
    assert.deepEqual([read(agents), read(file)], [upgraded, bom + bundled]);
    await cli('rollback', '--id', skillBackup);
    await cli('rollback', '--id', fenceBackup);
    assert.deepEqual([read(agents), read(file), ownership()], [old, prior, original]);
    const custom = old.replace('What did we try', 'Local guidance');
    writeFileSync(agents, custom);
    writeFileSync(file, prior + 'Local edit');
    await assert.rejects(update(), conflict);
    await assert.rejects(install('--generic'), conflict);
    assert.deepEqual([read(agents), read(file), ownership()], [custom, prior + 'Local edit', original]);
  });
}

for (const managed of [false, true]) {
  upgrade('v0.5.1', managed, managed ? '\n' : '\r\n');
  upgrade('pre-rollover', managed, '\n');
  upgrade('pre-rollover', managed, '\r\n');
  upgrade('pre-rollover', managed, '\n', '\uFEFF');
  upgrade('pre-rollover', managed, '\r\n', '\uFEFF');
}

test('project Skill dry runs and conflicts leave both hosts untouched, force saves a private snapshot', async t => {
  const { root, home, git, cli, install, backups, managed } = await fixture(t);
  await git('init', '-q');
  const exclude = join(root, '.git/info/exclude');
  const before = read(exclude);
  assert.match(await install('--dry-run'), /installed .*SKILL.md/);
  assert.deepEqual(readdirSync(root), ['.git']);
  assert.equal(read(exclude), before);
  await install();
  assert.equal(read(skill(root)), bundled);
  assert.ok(read(managed).includes(sha256(bundled)));
  assert.ok(!existsSync(skill(home)));
  assert.match(await install('--dry-run'), /up-to-date/);
  const edit = 'private change\n';
  writeFileSync(skill(root), edit);
  unlinkSync(skill(root, '.claude'));
  const previous = ids(backups);
  assert.match(await install('--dry-run'), /conflict/i);
  await assert.rejects(install(), (err: {stdout: string; stderr: string}) =>
    !err.stdout.includes('installed') && /--force/.test(err.stderr));
  assert.equal(read(skill(root)), edit);
  assert.ok(!existsSync(skill(root, '.claude')));
  assert.deepEqual(ids(backups), previous);
  assert.match(await install('--force', '--dry-run'), /updated/);
  assert.equal(read(skill(root)), edit);
  await install('--force');
  assert.equal(read(skill(root)), bundled);
  assert.equal(read(skill(root, '.claude')), bundled);
  const { id, dir, path, manifest } = snapshot(backups, 'install-skill');
  const i = manifest.files.findIndex((f: { path: string }) => f.path.replaceAll('\\', '/') === '.agents/skills/agent-report/SKILL.md');
  assert.ok(i >= 0);
  assert.partialDeepStrictEqual(manifest.files[i], { existed: true, pre_sha256: sha256(edit), post_sha256: sha256(bundled) });
  const raw = join(dir, i + '.bin');
  assert.equal(read(raw), edit);
  assert.ok(!read(path).includes(edit));
  if (process.platform !== 'win32') {
    for (const d of [backups, dir]) assert.equal(statSync(d).mode & 0o777, 0o700);
    for (const f of [managed, raw, path]) assert.equal(statSync(f).mode & 0o777, 0o600);
  }
  assert.equal((await git('status', '--porcelain', '--', '.sitrepd')).stdout, '');
  const list = await cli('rollback', '--workspace', root, '--list');
  assert.ok(list.includes(id) && list.includes('SKILL.md') && list.includes('install-skill'));
  assert.doesNotMatch(list, /private change/);
  const preview = await cli('rollback', '--dry-run', '--id', id);
  assert.match(preview, /SKILL.md/);
  assert.doesNotMatch(preview, /private change/);
  assert.equal(read(skill(root)), bundled);
  await cli('rollback', '--id', id);
  assert.equal(read(skill(root)), edit);
  assert.ok(!existsSync(skill(root, '.claude')));
});

test('nested project installs keep private metadata and rollback in the Git root', async t => {
  const { root, git, cli, managed } = await fixture(t);
  await git('init', '-q');
  const nested = join(root, 'src');
  mkdirSync(nested);
  await cli('install-skill', '--project', nested);
  assert.deepEqual(readdirSync(nested), []);
  assert.equal(read(skill(root)), bundled);
  assert.ok(existsSync(managed));
  assert.equal((await git('status', '--porcelain', '--', '.sitrepd')).stdout, '');
  await cli('rollback', '--workspace', nested);
  assert.ok(!existsSync(skill(root)));
});

test('project discovery cannot implicitly widen a nested install to a home dotfiles repo', async t => {
  const { home, git, install } = await fixture(t);
  await git('init', '-q', home);
  await assert.rejects(install(), /home directory/);
  assert.ok(!existsSync(skill(home)));
});

test('uninstall from the home directory still requires opt-in to remove global Skills', async t => {
  const { home, cli } = await fixture(t);
  const paths = ['.agents', '.claude', '.gemini/config'].map(name => skill(home, name));
  await cli('install-skill');
  await cli('uninstall', '--workspace', home);
  for (const path of paths) assert.equal(read(path), bundled);
  await cli('uninstall', '--workspace', home, '--global-skills');
  assert.ok(paths.every(path => !existsSync(path)));
});

test('four generic enable and uninstall cycles keep the original 11 bytes', async t => {
  const { cli, agents, managed } = await fixture(t);
  const original = Buffer.from('local note\n');
  writeFileSync(agents, original);
  const sizes = [statSync(agents).size];
  for (let i = 0; i < 4; i++) {
    await cli('enable', '--generic');
    await cli('uninstall');
    sizes.push(statSync(agents).size);
    assert.deepEqual(readFileSync(agents), original);
    assert.ok(!existsSync(managed));
  }
  assert.deepEqual(sizes, [11, 11, 11, 11, 11]);
  t.diagnostic('AGENTS.md bytes: ' + sizes.join(' → '));
});

test('uninstall preserves empty files, BOM, whitespace, mixed EOLs and missing final EOL', async t => {
  const { cli, agents, claude, managed } = await fixture(t);
  for (const [a, c] of [
    [null, ''], ['local note', 'local note\n\n'], ['local note\r\n', '\uFEFF'],
    ['\uFEFFone\r\ntwo\n', ' \t\r\n  '],
  ] as const) {
    if (a !== null) writeFileSync(agents, a);
    writeFileSync(claude, c);
    await cli('init');
    const installed = [agents, claude, managed].map(read);
    await cli('enable', '--generic', '--claude');
    await cli('uninstall', '--dry-run');
    assert.deepEqual([agents, claude, managed].map(read), installed);
    await cli('uninstall');
    if (a === null) assert.ok(!existsSync(agents));
    else assert.equal(read(agents), a);
    assert.equal(read(claude), c);
    assert.ok(!existsSync(managed));
  }
});

test('outside edits survive forced removal and rollback restores both fence records', async t => {
  const { cli, agents, claude, managed } = await fixture(t);
  writeFileSync(agents, 'old');
  writeFileSync(claude, 'old\r\n');
  await cli('enable');
  const block = read(agents).slice('old\n\n'.length, -1);
  writeFileSync(agents, 'edited\n\n' + block.replace('Continuous', 'Custom') + '\n\nmore');
  writeFileSync(claude, read(claude).replace('old\r\n\r\n', 'edited\r\n'));
  const edited = [agents, claude, managed].map(read);
  await assert.rejects(cli('uninstall'), conflict);
  await cli('uninstall', '--force', '--dry-run');
  assert.deepEqual([agents, claude, managed].map(read), edited);
  await cli('uninstall', '--force');
  assert.equal(read(agents), 'edited\n\nmore');
  assert.equal(read(claude), 'edited\r\n');
  assert.ok(!existsSync(managed));
  await cli('rollback');
  assert.deepEqual([agents, claude, managed].map(read), edited);
});

test('legacy manifests never claim blank lines around moved fences', async t => {
  const { cli, agents, claude, managed } = await fixture(t);
  await cli('init');
  const block = read(agents).slice(0, -1);
  const entries = json(managed);
  delete entries['fence:AGENTS.md'];
  delete entries['fence:CLAUDE.md'];
  writeFileSync(managed, JSON.stringify(entries));
  writeFileSync(agents, 'user\n\n' + block + '\n\nmore');
  await cli('enable');
  await cli('uninstall');
  assert.equal(read(agents), 'user\n\n\n\nmore');
  assert.ok(!existsSync(claude) && !existsSync(managed));
});

test('custom fences require force for init, enable and uninstall, with byte-exact rollback', async t => {
  const { agents, claude, config, cli, backups } = await fixture(t);
  const prefix = '\uFEFF# Project rules\r\n';
  const suffix = '\r\nUser notes  ';
  const custom = prefix + '<!-- sitrepd:begin -->\r\nPrivate edits\r\n<!-- sitrepd:end -->' + suffix;
  writeFileSync(claude, custom);
  for (const op of ['init', 'enable', 'uninstall']) {
    await assert.rejects(cli(op), conflict);
    assert.equal(read(claude), custom);
    assert.ok(!existsSync(agents) && !existsSync(config));
    await cli(op, '--force');
    const { id } = snapshot(backups, op);
    const result = read(claude);
    assert.ok(result.startsWith(prefix) && result.endsWith('User notes  '));
    assert.ok(!result.includes('Private edits'));
    assert.equal(result.includes('<!-- sitrepd:begin -->'), op !== 'uninstall');
    if (op === 'uninstall') assert.equal(result, prefix + suffix);
    await cli('rollback', '--id', id);
    assert.equal(read(claude), custom);
    assert.ok(!existsSync(agents) && !existsSync(config));
  }
  writeFileSync(claude, '<!-- sitrepd:begin -->\n');
  await assert.rejects(cli('uninstall', '--force'));
  assert.equal(read(claude), '<!-- sitrepd:begin -->\n');
});

test('a previously managed digest authorizes only the matching target and requires private state', async t => {
  const { root, cli, install, managed, backups } = await fixture(t);
  await install();
  const old = 'previously managed Skill\n';
  const manifest = json(managed);
  manifest['.agents/skills/agent-report/SKILL.md'] = sha256(old);
  writeFileSync(managed, JSON.stringify(manifest));
  for (const name of ['.claude', '.agents']) writeFileSync(skill(root, name), old);
  await assert.rejects(install('--claude'), conflict);
  assert.match(await install('--codex'), /updated/);
  assert.equal(read(skill(root)), bundled);
  assert.equal(read(skill(root, '.claude')), old);
  const unprotect = async (path: string) => {
    if (process.platform === 'win32') {
      await exec('icacls.exe', [path, '/grant', '*S-1-1-0:R'], { windowsHide: true });
    } else {
      chmodSync(path, 0o644);
    }
  };
  const { path } = snapshot(backups, 'install-skill');
  await unprotect(path);
  await assert.rejects(cli('rollback'));
  assert.equal(read(skill(root)), bundled);
  await unprotect(managed);
  await assert.rejects(install('--force'));
  assert.equal(read(skill(root, '.claude')), old);
});

test('disable snapshot restores preferences, binding and all removed hooks as one operation', async t => {
  const { root, cli, endpoint, client, pointer, hooks, config, agents, backups } = await fixture(t);
  await cli('enable', '--hooks', ...endpoint);
  const settings = read(config);
  const rules = read(agents);
  const handlers = read(hooks);
  const binding = JSON.stringify({ task_id: 'demo', actor: 'tester', port: client.endpoint.port, data_dir: client.endpoint.dataDir });
  writeFileSync(pointer, binding);
  await cli('disable', '--remove-hooks');
  assert.equal(read(agents), rules);
  assert.equal(json(config).enabled, false);
  assert.ok(!existsSync(pointer));
  assert.ok(!existsSync(join(root, '.agents/hooks.json')));
  snapshot(backups, 'disable');
  await cli('rollback');
  assert.equal(read(config), settings);
  assert.equal(read(pointer), binding);
  assert.equal(read(hooks), handlers);
  assert.ok(existsSync(join(root, '.agents/hooks.json')));
});

test('uninstall preserves non-managed content, globals, live daemon and history, rollback rejects intervening edits', async t => {
  const { cli, install, root, home, agents, claude, config, pointer, hooks, endpoint, dataDir, client, backups } = await fixture(t);
  const user = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo user' }] }] }, private: 'fixture-secret' };
  const agy = join(root, '.agents/hooks.json');
  const settings = join(root, '.claude/settings.local.json');
  await cli('install-skill');
  await install();
  mkdirSync(dirname(hooks));
  writeFileSync(hooks, JSON.stringify(user));
  const unrelated = join(root, '.agents/skills/other/SKILL.md');
  mkdirSync(dirname(unrelated));
  writeFileSync(unrelated, 'other');
  await cli('enable', '--hooks', ...endpoint);
  writeFileSync(agents, 'before\n' + read(agents) + 'after  ');
  await cli('start', 'History stays', '--task', 'retained', '--next', 'Check', ...endpoint);
  const health = await getHealth(client.endpoint);
  assert.ok(health);
  const paths = [agents, claude, config, pointer, hooks, agy, settings, skill(root), skill(root, '.claude')];
  const original = paths.map(read);
  const previous = ids(backups);
  const preview = await cli('uninstall', '--workspace', root, ...endpoint, '--dry-run');
  assert.match(preview, /AGENTS.md/);
  assert.doesNotMatch(preview, /fixture-secret/);
  assert.deepEqual(paths.map(read), original);
  assert.deepEqual(ids(backups), previous);
  const output = await cli('uninstall', ...endpoint);
  assert.ok(output.includes(dataDir));
  assert.match(output, /sitrepd down/);
  assert.match(output, /sitrepd purge-history --confirm/);
  assert.equal((await getHealth(client.endpoint))?.instance, health.instance);
  assert.ok(existsSync(join(dataDir, 'sitrepd.sqlite')));
  assert.equal((await client.get('retained')).goal, 'History stays');
  assert.deepEqual(json(hooks), user);
  assert.ok(!existsSync(settings) || !read(settings).includes('--managed-v1'));
  for (const file of [claude, config, pointer, agy, dirname(skill(root)), dirname(skill(root, '.claude'))]) {
    assert.ok(!existsSync(file), file);
  }
  assert.equal(read(unrelated), 'other');
  assert.equal(read(skill(home)), bundled);
  assert.match(read(agents), /^before\n+after  $/);
  const after = read(agents);
  const { id } = snapshot(backups, 'uninstall');
  writeFileSync(claude, 'new user file');
  await assert.rejects(cli('rollback'), conflict);
  assert.equal(read(claude), 'new user file');
  assert.equal(read(agents), after);
  assert.ok(!existsSync(pointer) && !existsSync(skill(root)));
  unlinkSync(claude);
  writeFileSync(agents, after + 'more');
  await assert.rejects(cli('rollback', '--id', id), conflict);
  assert.equal(read(agents), after + 'more');
  assert.ok(!existsSync(config) && !existsSync(claude));
  assert.deepEqual(json(hooks), user);
  writeFileSync(agents, after);
  await cli('rollback');
  assert.deepEqual(paths.map(read), original);
});

test('uninstall preflights edited hooks and project or global Skills before removing any files', async t => {
  const { home, root, cli, install, config, hooks, agents, backups } = await fixture(t);
  await cli('install-skill');
  await install();
  await cli('enable', '--hooks');
  const original = read(agents);
  const previous = ids(backups);
  const unsafe = async (...args: string[]) => {
    await assert.rejects(cli('uninstall', ...args), conflict);
    assert.equal(read(agents), original);
    assert.ok(existsSync(config) && existsSync(skill(root, '.claude')));
    assert.deepEqual(ids(backups), previous);
  };
  const edited = json(hooks);
  edited.hooks.Stop[0].hooks[0].timeout = 44;
  writeFileSync(hooks, JSON.stringify(edited));
  await unsafe();
  assert.deepEqual(json(hooks), edited);
  edited.hooks.Stop[0].hooks[0].timeout = 3;
  writeFileSync(hooks, JSON.stringify(edited));
  writeFileSync(skill(root), 'custom project');
  await assert.rejects(cli('uninstall'), /--force to back up and remove/);
  await unsafe();
  assert.equal(read(skill(root)), 'custom project');
  writeFileSync(skill(root), bundled);
  const globals = ['.agents', '.claude', '.gemini/config'].map(d => skill(home, d));
  writeFileSync(globals[2], 'custom global');
  await unsafe('--global-skills');
  assert.equal(read(globals[2]), 'custom global');
  await cli('uninstall', '--global-skills', '--force', '--dry-run');
  assert.ok(globals.every(existsSync) && existsSync(skill(root)));
  await cli('uninstall', '--global-skills', '--force');
  assert.ok(globals.every(path => !existsSync(path)) && !existsSync(skill(root)));
  const dir = join(home, '.local/share/sitrepd/skill-backups');
  const files = readdirSync(dir, { recursive: true, encoding: 'utf8' });
  assert.ok(files.some(f => f.endsWith('.bin') && read(join(dir, f)) === 'custom global'));
});

test('concurrent edits produce one snapshot of each actual change and serialize rollback', async t => {
  const { root, cli, install, backups } = await fixture(t);
  await install();
  const before = ids(backups);
  writeFileSync(skill(root), 'one edit');
  const concurrent = (run: () => Promise<string>) => Promise.allSettled(Array.from({ length: 3 }, run));
  const installs = await concurrent(() => install('--force'));
  assert.ok(installs.some(r => r.status === 'fulfilled'));
  assert.equal(read(skill(root)), bundled);
  assert.equal(ids(backups).length, before.length + 1);
  const { id } = snapshot(backups, 'install-skill');
  const rolls = await concurrent(() => cli('rollback', '--id', id));
  assert.equal(rolls.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(read(skill(root)), 'one edit');
  const removals = await concurrent(() => cli('uninstall', '--force'));
  assert.ok(removals.some(r => r.status === 'fulfilled'));
  assert.equal(ids(backups).length, before.length + 2);
  assert.ok(!existsSync(skill(root)));
  await cli('rollback');
  assert.equal(read(skill(root)), 'one edit');
});

test('hardlinked managed state, settings and backup files block mutation even with force', async t => {
  const { home, root, cli, install, config, agents, hooks, managed, backups } = await fixture(t);
  await cli('install-skill');
  await install();
  await cli('enable', '--hooks');
  const extra = join(home, 'alias');
  for (const file of [managed, config, agents, hooks, skill(root), join(home, '.local/share/sitrepd/managed-skills.json')]) {
    const original = read(file);
    linkSync(file, extra);
    await assert.rejects(cli('uninstall', '--global-skills', '--force'));
    assert.equal(read(file), original);
    assert.equal(read(extra), original);
    unlinkSync(extra);
  }
  await cli('uninstall');
  const { dir, path } = snapshot(backups, 'uninstall');
  for (const file of [path, join(dir, '0.bin')]) {
    linkSync(file, extra);
    await assert.rejects(cli('rollback'));
    assert.ok(!existsSync(agents) && !existsSync(skill(root)));
    unlinkSync(extra);
  }
  await cli('rollback');
  linkSync(skill(root), extra);
  await assert.rejects(cli('uninstall', '--force'));
  assert.equal(read(extra), bundled);
});

test('redirected backup or target directories are refused by rollback and uninstall', async t => {
  const { home, root, cli, install, backups, agents } = await fixture(t);
  await install();
  await cli('enable');
  const redirect = async (dir: string, check: () => Promise<void>) => {
    const outside = join(home, 'outside');
    renameSync(dir, outside);
    symlinkSync(outside, dir, 'junction');
    const before = readdirSync(outside);
    await check();
    assert.deepEqual(readdirSync(outside), before);
    unlinkSync(dir);
    renameSync(outside, dir);
  };
  await redirect(backups, async () => {
    await assert.rejects(cli('uninstall', '--force'));
    await assert.rejects(cli('rollback', '--list'));
    assert.ok(existsSync(agents));
  });
  await redirect(join(root, '.agents'), async () => {
    await assert.rejects(cli('uninstall', '--force'));
    assert.ok(existsSync(agents));
  });
  await cli('install-skill');
  await redirect(join(home, '.local/share/sitrepd/skill-backups'), async () => {
    const previous = ids(backups);
    await assert.rejects(cli('uninstall', '--global-skills'));
    assert.deepEqual(ids(backups), previous);
    assert.equal(read(skill(root)), bundled);
    assert.equal(read(skill(home)), bundled);
    assert.ok(existsSync(agents));
  });
  await cli('uninstall');
  await redirect(join(root, '.agents'), async () => {
    await assert.rejects(cli('rollback'));
    assert.ok(!existsSync(agents));
  });
});

test('rollback rejects tracked backups, traversal, modified copies and re-created hardlinked targets', async t => {
  const { git, home, cli, agents, claude, backups } = await fixture(t);
  await git('init', '-q');
  await cli('init');
  const block = read(agents);
  const alias = join(home, 'other');
  linkSync(claude, alias);
  await assert.rejects(cli('rollback'));
  assert.equal(read(agents), block);
  unlinkSync(alias);
  await cli('uninstall');
  const { id, dir, path, manifest } = snapshot(backups, 'uninstall');
  const relative = '.sitrepd/backups/' + id + '/manifest.json';
  await git('add', '-f', '--', relative);
  await assert.rejects(cli('rollback'), /Git/);
  await git('rm', '--cached', '--', relative);
  await assert.rejects(cli('rollback', '--id', '../' + id));
  const pristine = read(path);
  manifest.files[0].path = '../other';
  writeFileSync(path, JSON.stringify(manifest));
  await assert.rejects(cli('rollback'));
  assert.ok(!existsSync(alias) && !existsSync(agents));
  writeFileSync(path, pristine);
  writeFileSync(join(dir, '0.bin'), 'modified');
  await assert.rejects(cli('rollback'));
  assert.ok(!existsSync(agents) && !existsSync(claude));
});

test('damaged workspace metadata can be previewed, removed and restored byte for byte', async t => {
  const { cli, config, pointer, agents, endpoint } = await fixture(t);
  await cli('enable', ...endpoint);
  for (const path of [config, pointer]) {
    const before = existsSync(path) ? read(path) : null;
    writeFileSync(path, '{damaged');
    await cli('uninstall', '--dry-run');
    assert.equal(read(path), '{damaged');
    await cli('uninstall', ...(path === pointer ? ['--force'] : []));
    assert.ok(!existsSync(config) && !existsSync(agents) && !existsSync(pointer));
    await cli('rollback');
    assert.equal(read(path), '{damaged');
    if (before === null) unlinkSync(path);
    else writeFileSync(path, before);
  }
});

test('a managed group with extra fields requires explicit repair and a failed batch reports no removals', async t => {
  const { cli, root, hooks } = await fixture(t);
  await cli('enable', '--hooks');
  const settings = join(root, '.claude/settings.local.json');
  const doc = json(settings);
  doc.hooks.SessionStart[0].description = 'user group';
  writeFileSync(settings, JSON.stringify(doc));
  await cli('enable', '--hooks');
  assert.deepEqual(json(settings), doc);
  assert.equal(JSON.parse(await cli('doctor', '--json')).hooks.claude, 'outdated');
  const before = read(hooks);
  await assert.rejects(cli('uninstall'), (err: {stdout: string; stderr: string}) =>
    !err.stdout.includes('removed') && /conflict/.test(err.stderr));
  assert.equal(read(hooks), before);
  await cli('enable', '--hooks', '--force');
  const report = JSON.parse(await cli('doctor', '--json'));
  assert.equal(report.hooks.claude, 'installed');
  assert.deepEqual(report.security.managed_conflicts, []);
  await cli('rollback');
  assert.deepEqual(json(settings), doc);
});

test('disabled grouped hooks stay disabled while uninstall removes only recognized entries', async t => {
  const { cli, root } = await fixture(t);
  const settings = join(root, '.claude/settings.local.json');
  mkdirSync(dirname(settings));
  const disabled = { disableAllHooks: true };
  writeFileSync(settings, JSON.stringify(disabled));
  await cli('enable', '--hooks');
  await cli('uninstall');
  assert.deepEqual(json(settings), disabled);

  for (const edited of [false, true]) {
    writeFileSync(settings, '{}');
    await cli('enable', '--hooks');
    const doc = json(settings);
    doc.disableAllHooks = true;
    if (edited) doc.hooks.SessionStart[0].hooks[0].timeout = 66;
    writeFileSync(settings, JSON.stringify(doc));
    const report = JSON.parse(await cli('doctor', '--json'));
    assert.equal(report.hooks.claude, 'fallback');
    assert.ok(report.security.managed_conflicts.includes('.claude/settings.local.json'));
    if (edited) {
      await assert.rejects(cli('uninstall'), conflict);
      assert.deepEqual(json(settings), doc);
      await cli('uninstall', '--force');
    } else {
      await cli('uninstall');
    }
    assert.deepEqual(json(settings), disabled);
  }
});
