import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { executable, freePort } from './backend.js';

const read = (path: string) => readFileSync(path, 'utf8');
const json = (path: string) => JSON.parse(read(path));
const write = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value));

async function fixture(t: TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'sitrepd hooks-')));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 4 }));
  const cwd = join(home, 'repo');
  const data = join(home, 'data');
  const port = String(await freePort());
  const codex = join(cwd, '.codex/hooks.json');
  const claude = join(cwd, '.claude/settings.local.json');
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
  return { cwd, port, config, pointer, data, options, cli, enable, doctor, codex, claude };
}

test('both hosts route each source exactly once and only Codex runs Stop asynchronously', async t => {
  const { enable, doctor, codex, claude } = await fixture(t);
  const preview = enable('--dry-run');
  for (const name of ['session-start', 'resume', 'compact', 'stop']) {
    assert.ok(preview.includes('sitrepd hook ' + name));
  }
  assert.ok(!existsSync(codex) && !existsSync(claude));
  enable();
  const report = doctor();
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

test('reminders never consume stdin, read pointer text, contact the service, or request another turn', async t => {
  const { cwd, port, config, pointer, data, options, cli, enable } = await fixture(t);
  let connections = 0;
  const trap = createServer().on('connection', socket => { connections++; socket.destroy(); });
  trap.listen(Number(port), '127.0.0.1');
  await once(trap, 'listening');
  t.after(() => { trap.close(); });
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
      assert.match(payload.systemMessage, /milestones/);
    } else {
      assert.deepEqual(Object.keys(payload), ['hookSpecificOutput']);
      assert.equal(payload.hookSpecificOutput.hookEventName, 'SessionStart');
      assert.match(payload.hookSpecificOutput.additionalContext, /pointer present.*sitrepd begin.*--intent parallel/);
    }
    const proc = spawn(executable, args, { ...options, env: { ...options.env, PATH: '' } });
    const closed = once(proc, 'close');
    let text = '';
    proc.stdout.on('data', chunk => { text += chunk; });
    // Leave stdin open. Any attempt to read the payload to EOF times out.
    assert.deepEqual(await closed, [0, null]);
    assert.equal(text.trim(), output);
    assert.equal(execFileSync(executable, args, { ...options, input: '{"prompt":"secret-input"}', encoding: 'utf8' }).trim(), output);
  }
  assert.equal(read(pointer), 'secret-pointer');
  assert.deepEqual(readdirSync(join(cwd, '.sitrepd')), files);
  assert.equal(existsSync(data), false);
  assert.equal(connections, 0);
  assert.equal(cli('hook', 'unknown'), '');
  assert.equal(cli('hook', 'stop', '--unknown'), '');
  writeFileSync(config, '{');
  for (const name of ['resume', 'compact', 'stop']) assert.equal(cli('hook', name), '');
  write(config, { v: 1, enabled: false });
  for (const name of ['resume', 'compact', 'stop']) assert.equal(cli('hook', name), '');
});

test('legacy, duplicate and partially edited hooks upgrade without disturbing user handlers', async t => {
  const { enable, doctor, cli, codex, claude } = await fixture(t);
  const old = { type: 'command', command: 'sitrepd hook session-start --managed-v1', timeout: 3 };
  const own = { type: 'command', command: 'sitrepd hook resume --managed-v1 --workspace elsewhere' };
  const stop = { type: 'command', command: 'sitrepd hook stop' };
  const custom = { SessionStart: [{ hooks: [own] }], Stop: [{ hooks: [stop] }], PostCompact: [] };
  write(codex, { hooks: { ...custom, SessionStart: [{ hooks: [own, old, old] }] } });
  write(claude, { hooks: { SessionStart: [{ hooks: [old] }] } });
  assert.deepEqual(doctor().hooks, { codex: 'outdated', claude: 'outdated' });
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
  assert.deepEqual(doctor().hooks, { codex: 'missing', claude: 'missing' });
  unlinkSync(codex);
  write(claude, { hooks: { Stop: [{ hooks: 'broken' }] }, env: { PRIVATE: 'secret' } });
  const invalid = read(claude);
  enable();
  assert.equal(read(claude), invalid);
  assert.equal(doctor().hook_checkpoints.claude.stop, 'fallback');
  assert.equal(doctor().hooks.codex, 'installed');
});
