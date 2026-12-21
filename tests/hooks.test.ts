import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync,
  statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { executable, freePort } from './backend.js';

const read = (path: string) => readFileSync(path, 'utf8');
const json = (path: string) => JSON.parse(read(path));
const write = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value));
const agyCommand = 'sitrepd hook session-start --host agy --workspace .. --managed-v1';
const agyHook = { SessionStart: [{ type: 'command', command: agyCommand, timeout: 3 }] };

async function fixture(t: TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'sitrepd hooks-')));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 4 }));
  const cwd = join(home, 'repo');
  const data = join(home, 'data');
  const port = String(await freePort());
  const codex = join(cwd, '.codex/hooks.json');
  const claude = join(cwd, '.claude/settings.local.json');
  const agy = join(cwd, '.agents/hooks.json');
  const pointer = join(cwd, '.sitrepd/current.json');
  const config = join(cwd, '.sitrepd/config.json');
  mkdirSync(join(cwd, '.codex'), { recursive: true });
  mkdirSync(join(cwd, '.claude'));
  const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    SITREPD_PORT: port, SITREPD_DATA_DIR: data, SITREPD_TASK: 'secret-task' };
  const options = { cwd, env, windowsHide: true, timeout: 3000 };
  const cli = (...args: string[]) => execFileSync(executable, args,
    { ...options, encoding: 'utf8', stdio: 'pipe' }).trim();
  const enable = (...args: string[]) => cli('enable', '--hooks', '--port', port, '--data-dir', data, ...args);
  const doctor = () => JSON.parse(cli('doctor', '--json'));
  return { cwd, port, config, pointer, data, options, cli, enable, doctor, codex, claude, agy };
}

test('default hooks cover three hosts, with Stop only for Claude and Codex', async t => {
  const { cwd, enable, doctor, codex, claude, agy } = await fixture(t);
  const preview = enable('--dry-run');
  for (const name of ['session-start', 'resume', 'compact', 'stop']) {
    assert.ok(preview.includes('sitrepd hook ' + name));
  }
  assert.ok(preview.includes(agyCommand));
  assert.ok(!existsSync(codex) && !existsSync(claude) && !existsSync(join(cwd, '.agents')));
  enable();
  const report = doctor();
  assert.deepEqual(report.hooks, { codex: 'installed', claude: 'installed', agy: 'installed' });
  assert.deepEqual(report.hook_checkpoints.agy, { 'session-start': 'installed' });
  assert.deepEqual(json(agy), { sitrepd: agyHook });
  assert.ok(!existsSync(join(cwd, 'GEMINI.md')));
  for (const [host, path] of Object.entries({ codex, claude })) {
    const { hooks } = json(path);
    assert.deepEqual(Object.keys(hooks).sort(), ['SessionStart', 'Stop']);
    assert.deepEqual(report.hook_checkpoints[host], {
      'session-start': 'installed', resume: 'installed', compact: 'installed', stop: 'installed',
    });
    for (const source of ['startup', 'clear', 'fork', 'resume', 'compact', 'precompact']) {
      const matches = hooks.SessionStart.filter((group: { matcher: string }) => new RegExp(group.matcher).test(source));
      const name = ['resume', 'compact'].includes(source) ? source : 'session-start';
      assert.deepEqual(matches.flatMap((group: { hooks: unknown[] }) => group.hooks),
        source === 'precompact' ? [] : [{ type: 'command', command: 'sitrepd hook ' + name + ' --managed-v1', timeout: 3 }]);
    }
    assert.deepEqual(hooks.Stop, [{ hooks: [{
      type: 'command', command: 'sitrepd hook stop --managed-v1', timeout: 3, ...(host === 'codex' && { async: true }),
    }] }]);
  }
});

test('agy shares AGENTS.md with Codex but selects its own hooks independently', async t => {
  const { cwd, config, cli, enable, codex, claude, agy } = await fixture(t);
  const rules = join(cwd, 'AGENTS.md');
  assert.ok(cli('init', '--agy').includes('created ' + rules));
  assert.ok(!existsSync(config));
  const block = read(rules);
  assert.equal(cli('init', '--agents', '--agy').split(rules).length - 1, 1);
  unlinkSync(rules);
  cli('enable', '--agy');
  assert.equal(read(rules), block);
  assert.equal(json(config).enabled, true);
  assert.ok(!existsSync(agy));
  const preview = enable('--agy', '--dry-run');
  assert.ok(preview.includes(agyCommand));
  assert.ok(!existsSync(join(cwd, '.agents')));
  enable('--agy');
  assert.deepEqual(json(agy), { sitrepd: agyHook });
  assert.ok(!existsSync(codex) && !existsSync(claude));
  assert.equal(enable('--agents', '--agy').split(rules).length - 1, 1);
  assert.ok(existsSync(codex) && !existsSync(claude));
  assert.ok(!existsSync(join(cwd, 'CLAUDE.md')) && !existsSync(join(cwd, 'GEMINI.md')));
});

test('agy manages one named hook and preserves other hooks and pre-existing empty objects', async t => {
  const { cwd, cli, enable, doctor, agy } = await fixture(t);
  const user = { custom: { Stop: [{ type: 'command', command: 'private-command' }] } };
  mkdirSync(join(cwd, '.agents'));
  write(agy, user);
  const check = (status: string) => {
    const report = doctor();
    assert.equal(report.hooks.agy, status);
    assert.deepEqual(report.hook_checkpoints.agy, { 'session-start': status });
    return report;
  };
  check('missing');
  assert.ok(!enable('--agy', '--dry-run').includes('private-command'));
  assert.deepEqual(json(agy), user);
  enable('--agy');
  check('installed');
  const expected = { ...user, sitrepd: { ...agyHook, enabled: true } };
  assert.deepEqual(json(agy), expected);
  const stamp = new Date('2001-01-01T00:00:00Z');
  utimesSync(agy, stamp, stamp);
  enable('--agy');
  assert.equal(statSync(agy).mtimeMs, stamp.getTime());
  const changed = json(agy);
  changed.sitrepd.SessionStart[0].timeout = 99;
  write(agy, changed);
  assert.ok(check('outdated').commands.some((s: string) => s.includes('enable --hooks --agy --dry-run')));
  enable('--agy');
  assert.deepEqual(json(agy), changed);
  enable('--agy', '--force');
  assert.deepEqual(json(agy), expected);
  assert.match(cli('disable', '--remove-hooks', '--dry-run'), /hooks\.json/);
  assert.deepEqual(json(agy), expected);
  cli('disable', '--remove-hooks');
  assert.deepEqual(json(agy), user);
  check('missing');
  enable('--agy');
  write(agy, { sitrepd: json(agy).sitrepd });
  cli('disable', '--remove-hooks');
  assert.deepEqual(json(agy), {});
  write(agy, {});
  enable('--agy');
  enable('--agy');
  cli('disable', '--remove-hooks');
  assert.deepEqual(json(agy), {});
});

test('agy falls back without rewriting ambiguous, unsafe or user-owned hook settings', async t => {
  const { cwd, agy, enable, cli, doctor } = await fixture(t);
  mkdirSync(join(cwd, '.agents'));
  const preserve = () => {
    const original = read(agy);
    enable('--agy');
    const report = doctor();
    assert.equal(report.hooks.agy, 'fallback');
    assert.deepEqual(report.hook_checkpoints.agy, { 'session-start': 'fallback' });
    assert.equal(read(agy), original);
    cli('disable', '--remove-hooks');
    assert.equal(read(agy), original);
  };
  for (const raw of [
    '{"custom":{},"custom":{}}',
    '{"custom":{"Stop":[],"Stop":[]}}',
    '{"sitrepd":{"SessionStart":[{"type":"command","command":"custom"}]}}',
    JSON.stringify({ sitrepd: { ...agyHook, enabled: false } }),
    '{}'.padEnd(1024 * 1024 + 1),
  ]) {
    writeFileSync(agy, raw);
    preserve();
  }
  write(agy, {});
  linkSync(agy, join(cwd, 'linked.json'));
  preserve();
  unlinkSync(agy);
  if (process.platform !== 'win32') {
    symlinkSync(join(cwd, 'linked.json'), agy);
    preserve();
  }
});

async function watchService(t: TestContext, port: string) {
  let connections = 0;
  const trap = createServer().on('connection', socket => { connections++; socket.destroy(); });
  trap.listen(Number(port), '127.0.0.1');
  await once(trap, 'listening');
  t.after(() => {
    trap.close();
    assert.equal(connections, 0);
  });
}

async function checkStdin(args: string[], options: Awaited<ReturnType<typeof fixture>>['options'], expected: string) {
  const proc = spawn(executable, args, { ...options, env: { ...options.env, PATH: '' } });
  const closed = once(proc, 'close');
  let text = '';
  proc.stdout.on('data', chunk => { text += chunk; });
  // Leave stdin open. Any attempt to read the payload to EOF times out.
  assert.deepEqual(await closed, [0, null]);
  assert.equal(text.trim(), expected);
  const input = '{"prompt":"secret-input","transcriptPath":"secret-path"}';
  assert.equal(execFileSync(executable, args, { ...options, input, encoding: 'utf8' }).trim(), expected);
}

for (const git of [true, false]) {
  test('agy SessionStart emits only protojson from .agents ' + (git ? 'in Git' : 'without Git'), async t => {
    const { cwd, port, config, pointer, data, options, cli, enable, agy } = await fixture(t);
    if (git) execFileSync('git', ['init', '-q'], options);
    await watchService(t, port);
    const host = { ...options, cwd: join(cwd, '.agents') };
    mkdirSync(host.cwd);
    const args = agyCommand.split(' ').slice(1);
    const hook = () => execFileSync(executable, args, { ...host, encoding: 'utf8' }).trim();
    const expected = (binding: string) => JSON.stringify({ injectSteps: [{ systemMessage: {
      systemMessage: 'Sitrepd enabled (' + binding + '). Main agent only. Start substantive work with ' +
        'sitrepd begin (or MCP begin_task). Check the returned action. Pin --task and specify --actor ' +
        'on updates. Use --intent parallel for independent concurrent work. Skip questions and chat.',
    } }] });
    assert.equal(hook(), '{}');
    enable('--agy', '--project', 'secret-project');
    assert.equal(hook(), expected('no pointer'));
    const settings = read(config);
    writeFileSync(config, '{');
    assert.equal(hook(), '{}');
    writeFileSync(config, settings);
    write(pointer, { task_id: 'secret-task', actor: 'secret-actor', port: Number(port), data_dir: data });
    assert.equal(hook(), expected('pointer present'));
    await checkStdin(args, host, expected('pointer present'));
    linkSync(pointer, join(cwd, 'linked-pointer'));
    assert.equal(hook(), '{}');
    unlinkSync(pointer);
    writeFileSync(pointer, 'broken');
    assert.equal(hook(), '{}');
    unlinkSync(pointer);
    cli('disable');
    assert.ok(existsSync(agy));
    assert.equal(hook(), '{}');
    cli('disable', '--remove-hooks');
    assert.ok(!existsSync(agy));
    assert.ok(!existsSync(data));
  });
}

test('Claude and Codex reminders ignore stdin and pointer text, never contact the service or request another turn', async t => {
  const { cwd, port, config, pointer, data, options, cli, enable } = await fixture(t);
  await watchService(t, port);
  enable('--project', 'secret-project');
  assert.equal(cli('hook', 'stop'), '');
  writeFileSync(pointer, 'secret-pointer');
  const files = readdirSync(join(cwd, '.sitrepd'));
  for (const name of ['session-start', 'resume', 'compact', 'stop']) {
    const args = ['hook', name, '--managed-v1'];
    const output = cli(...args);
    const payload = JSON.parse(output);
    assert.ok(!output.includes('secret'));
    if (name === 'stop') {
      assert.deepEqual(Object.keys(payload), ['systemMessage']);
      assert.match(payload.systemMessage, /milestones.*methods.*measurements.*decisions.*fixes.*receipts/);
      assert.match(payload.systemMessage, /Ending a turn does not authorize/);
      assert.ok(Buffer.byteLength(payload.systemMessage) <= 192);
    } else {
      assert.deepEqual(Object.keys(payload), ['hookSpecificOutput']);
      assert.equal(payload.hookSpecificOutput.hookEventName, 'SessionStart');
      const message = payload.hookSpecificOutput.additionalContext;
      assert.ok(Buffer.byteLength(message) <= 384);
      assert.match(message, /pointer present.*sitrepd begin.*--intent parallel/);
      if (name === 'session-start') assert.match(message, /Verify the goal.*action/);
      if (name === 'resume') assert.match(message, /pinned task.*resume --compact.*get_handoff.*sitrepd begin/);
      if (name === 'compact') assert.match(message, /pinned task.*main next step.*pending ask.*open problems.*method results.*delivery/);
    }
    await checkStdin(args, options, output);
  }
  assert.equal(read(pointer), 'secret-pointer');
  assert.deepEqual(readdirSync(join(cwd, '.sitrepd')), files);
  assert.equal(existsSync(data), false);
  assert.equal(cli('hook', 'unknown'), '');
  assert.equal(cli('hook', 'stop', '--unknown'), '');
  writeFileSync(config, '{');
  for (const name of ['resume', 'compact', 'stop']) assert.equal(cli('hook', name), '');
  write(config, { v: 1, enabled: false });
  for (const name of ['resume', 'compact', 'stop']) assert.equal(cli('hook', name), '');
});

test('legacy and duplicate hooks upgrade automatically, but edited handlers require force', async t => {
  const { enable, doctor, cli, codex, claude } = await fixture(t);
  const old = { type: 'command', command: 'sitrepd hook session-start --managed-v1', timeout: 3 };
  const own = { type: 'command', command: 'sitrepd hook resume --managed-v1 --workspace elsewhere' };
  const stop = { type: 'command', command: 'sitrepd hook stop' };
  const custom = { SessionStart: [{ hooks: [own] }], Stop: [{ hooks: [stop] }], PostCompact: [] };
  write(codex, { hooks: { ...custom, SessionStart: [{ hooks: [own, old, old] }] } });
  write(claude, { hooks: { SessionStart: [{ hooks: [old] }] } });
  assert.deepEqual(doctor().hooks, { codex: 'outdated', claude: 'outdated', agy: 'missing' });
  enable();
  const baseline = read(codex);
  const edited = json(codex);
  edited.hooks.SessionStart.pop();
  edited.hooks.Stop[1].hooks[0].async = false;
  write(codex, edited);
  const report = doctor();
  assert.equal(report.hooks.codex, 'outdated');
  assert.equal(report.hook_checkpoints.codex.compact, 'missing');
  assert.equal(report.hook_checkpoints.codex.stop, 'outdated');
  assert.ok(report.commands.some((line: string) => line.includes('enable --hooks --agents --dry-run')));
  enable('--agents');
  assert.deepEqual(json(codex), edited);
  enable('--agents', '--force');
  assert.equal(read(codex), baseline);
  const duplicate = json(codex);
  duplicate.hooks.Stop.push(duplicate.hooks.Stop[1]);
  write(codex, duplicate);
  assert.equal(doctor().hook_checkpoints.codex.stop, 'outdated');
  enable();
  assert.equal(read(codex), baseline);
  cli('disable', '--remove-hooks', '--dry-run');
  assert.equal(read(codex), baseline);
  cli('disable', '--remove-hooks');
  assert.deepEqual(json(codex), { hooks: custom });
  assert.deepEqual(json(claude), {});
  assert.deepEqual(doctor().hooks, { codex: 'missing', claude: 'missing', agy: 'missing' });
  unlinkSync(codex);
  write(claude, { hooks: { Stop: [{ hooks: 'broken' }] }, env: { PRIVATE: 'secret' } });
  const invalid = read(claude);
  enable();
  assert.equal(read(claude), invalid);
  assert.equal(doctor().hook_checkpoints.claude.stop, 'fallback');
  assert.equal(doctor().hooks.codex, 'installed');
});
