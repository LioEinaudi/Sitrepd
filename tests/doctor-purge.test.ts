import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { chmod, link, mkdir, readFile, readdir, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { executable, freePort, privateTempDir, readToken, scopes, startService } from './backend.js';

const exec = promisify(execFile);
const history = ['sitrepd.sqlite', 'sitrepd.sqlite-wal', 'sitrepd.sqlite-shm'];

async function fixture(t: TestContext) {
  const home = await realpath(privateTempDir());
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 4 }));
  const cwd = join(home, 'project');
  const dataDir = join(home, 'data');
  const port = await freePort();
  await mkdir(cwd);
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home,
    USERPROFILE: home, SITREPD_PORT: String(port), SITREPD_DATA_DIR: dataDir };
  const opts = { cwd, env, timeout: 15000, windowsHide: true };
  const cli = (...args: string[]) => exec(executable, args, opts);
  const purge = (...args: string[]) => cli('purge-history', '--confirm', ...args);
  const doctor = async () => JSON.parse((await cli('doctor', '--json')).stdout).security;
  return { home, cwd, dataDir, port, cli, purge, doctor, opts };
}

test('plain diagnostics and history screen terminal controls without altering JSON', async t => {
  const { cwd, dataDir, port, cli } = await fixture(t);
  const label = '宿主\r\ninjected\x1b[2J\x1b]52;x\x07\x9b\u202e\u2066';
  const path = join(cwd, label);
  await mkdir(join(cwd, '.sitrepd'));
  await writeFile(join(cwd, '.sitrepd/config.json'), JSON.stringify({ v: 1, enabled: true, port, data_dir: path }));
  const safe = (text: string) => {
    assert.match(text, /宿主/);
    assert.doesNotMatch(text, /[\r\x1b\x07\x9b\u202e\u2066]|\ninjected/);
  };
  for (const command of ['doctor', 'status']) {
    safe((await cli(command)).stdout);
    assert.equal(JSON.parse((await cli(command, '--json')).stdout).service.data_dir, path);
  }
  safe((await cli('uninstall', '--dry-run')).stdout);
  const service = await startService({ port, dataDir });
  try {
    await cli('start', label, '--task', 'terminal', '--next', label, '--no-bind', '--data-dir', dataDir);
    safe((await cli('status', '--data-dir', dataDir)).stdout);
    safe((await cli('resume', 'terminal', '--full')).stdout);
    assert.equal(JSON.parse((await cli('resume', 'terminal', '--full', '--json')).stdout).events[0].text, label);
  } finally {
    await service.close();
  }
});

test('Windows refuses inherited access and gives upgrade guidance', { skip: process.platform !== 'win32' }, async t => {
  const { cwd, dataDir, cli, opts } = await fixture(t);
  await exec('icacls.exe', [opts.env.HOME, '/grant', '*S-1-5-19:(OI)(CI)R'], opts);
  await mkdir(join(cwd, '.sitrepd'));
  await mkdir(dataDir);
  await writeFile(join(dataDir, 'write.token'), 'legacy-canary');
  for (const command of ['enable', 'up']) {
    await assert.rejects(cli(command), (e: any) => /icacls/.test(e.stderr) && !e.stderr.includes('legacy-canary'));
  }
  assert.match((await cli('doctor')).stdout, /icacls/);
  assert.deepEqual(await readdir(dataDir), ['write.token']);
});

test('doctor reports private token metadata, Git exclusions, conflicts and backup counts without reading out secrets', async t => {
  const { cwd, dataDir, port, cli, doctor, opts } = await fixture(t);
  assert.partialDeepStrictEqual(await doctor(), {
    tokens: { read: false, report: false, admin: false },
    permissions: { data_dir: 'missing', read: 'missing', report: 'missing', admin: 'missing' },
    git_excluded: 'not_git', managed_conflicts: [], backups_count: 0, read_auth: null,
  });
  assert.ok(!existsSync(dataDir));
  assert.deepEqual(await readdir(cwd), []);
  await exec('git', ['init', '-q'], opts);
  assert.equal((await doctor()).git_excluded, 'warning');
  await cli('enable', '--hooks', '--agents');
  await cli('install-skill', '--project', '.', '--codex');
  const skill = '.agents/skills/agent-report/SKILL.md';
  const hook = '.codex/hooks.json';
  const canary = randomBytes(16).toString('hex');
  await writeFile(join(cwd, skill), 'Cookie: ' + canary);
  await cli('install-skill', '--project', '.', '--codex', '--force');
  await writeFile(join(cwd, skill), 'Customized skill');
  await writeFile(join(cwd, 'AGENTS.md'), '<!-- sitrepd:begin -->\nBroken fence');
  await writeFile(join(cwd, hook), '{ "secret": "' + canary + '"');
  const backups = await readdir(join(cwd, '.sitrepd/backups'));
  assert.ok(backups.length > 0);
  const service = await startService({ port, dataDir });
  try {
    const legacy = randomBytes(32).toString('hex');
    await writeFile(join(dataDir, 'write.token'), legacy, { mode: 0o600 });
    const blocked = [canary, legacy, ...scopes.map(s => readToken(dataDir, s))];
    for (const flags of [[], ['--json']]) {
      const { stdout, stderr } = await cli('doctor', ...flags);
      for (const key of ['permissions', 'tokens', 'legacy_write_token', 'git_excluded',
        'managed_conflicts', 'backups_count', 'read_auth']) assert.ok(stdout.includes(key));
      for (const value of blocked) assert.ok(!(stdout + stderr).includes(value), 'secret in diagnostics');
    }
    const security = await doctor();
    assert.partialDeepStrictEqual(security, {
      tokens: { read: true, report: true, admin: true },
      permissions: { data_dir: 'ok', read: 'ok', report: 'ok', admin: 'ok' },
      git_excluded: 'ok', backups_count: backups.length, legacy_write_token: true, read_auth: true,
    });
    for (const path of ['AGENTS.md', skill, hook]) assert.ok(security.managed_conflicts.includes(path), path);
  } finally {
    await service.close();
  }
  await link(join(dataDir, 'report.token'), join(dataDir, 'alias'));
  assert.equal((await doctor()).permissions.report, 'warning');
  if (process.platform !== 'win32') {
    await chmod(join(dataDir, 'read.token'), 0o644);
    await chmod(dataDir, 0o755);
    assert.partialDeepStrictEqual((await doctor()).permissions, { data_dir: 'warning', read: 'warning' });
  }
  const config = join(cwd, '.sitrepd/config.json');
  await writeFile(config, JSON.stringify({ v: 1, enabled: true, project: 'Cookie: ' + canary }));
  for (const flags of [[], ['--json']]) {
    await assert.rejects(cli('doctor', ...flags), (error: { stdout: string; stderr: string }) =>
      !(error.stdout + error.stderr).includes(canary) && /withheld/.test(error.stderr));
  }
});

test('purge-history requires explicit confirmation, an offline port and the database lock even on another port', async t => {
  const { dataDir, port, cli, purge } = await fixture(t);
  await assert.rejects(cli('purge-history'), /--confirm.*sitrepd\.sqlite.*-wal.*-shm/);
  await assert.rejects(cli('purge-history', '--dry-run'), /--confirm/);
  assert.ok(!existsSync(dataDir));
  const service = await startService({ port, dataDir });
  const db = join(dataDir, history[0]);
  try {
    await assert.rejects(purge(), /sitrepd down/);
    await assert.rejects(purge('--port', String(await freePort())), /sitrepd down/);
    assert.ok(existsSync(db));
  } finally {
    await service.close();
  }
  const listener = createServer(socket => socket.destroy()).listen(port, '127.0.0.1');
  await once(listener, 'listening');
  try {
    await assert.rejects(purge(), /sitrepd down/);
  } finally {
    listener.close();
  }
  const holder = new DatabaseSync(db);
  try {
    holder.exec('BEGIN EXCLUSIVE');
    await assert.rejects(purge(), /sitrepd down/);
    assert.ok(existsSync(db));
  } finally {
    holder.close();
  }
  for (const name of history.slice(1)) await writeFile(join(dataDir, name), 'sidecar');
  await writeFile(join(dataDir, 'sitrepd.sqlite-journal'), 'keep');
  const before = (await readdir(dataDir)).sort();
  const tokens = scopes.map(s => readToken(dataDir, s));
  const preview = await purge('--dry-run');
  for (const name of history) assert.ok(preview.stdout.includes(name));
  assert.deepEqual((await readdir(dataDir)).sort(), before);
  await purge();
  assert.deepEqual((await readdir(dataDir)).sort(), before.filter(name => !history.includes(name)));
  assert.ok(scopes.every((s, i) => readToken(dataDir, s) === tokens[i]));
});

test('purge-history preflights all targets and rejects redirected directories and linked sidecars', async t => {
  const { home, dataDir, purge } = await fixture(t);
  await (await startService({ dataDir })).close();
  const db = join(dataDir, history[0]);
  const wal = join(dataDir, history[1]);
  const extra = join(home, 'unrelated');
  await writeFile(extra, 'preserve');
  await link(extra, wal);
  await assert.rejects(purge());
  assert.ok(existsSync(db) && existsSync(wal));
  await unlink(wal);
  if (process.platform !== 'win32') {
    await symlink(extra, wal);
    await assert.rejects(purge('--dry-run'));
    await assert.rejects(purge());
    await unlink(wal);
  }
  const alias = join(home, 'redirected');
  await symlink(dataDir, alias, 'junction');
  await assert.rejects(purge('--data-dir', alias));
  assert.ok(existsSync(db));
  assert.equal(await readFile(extra, 'utf8'), 'preserve');
});
