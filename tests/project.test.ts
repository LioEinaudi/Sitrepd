import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync,
  statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { executable, freePort, getHealth, stopDaemon, TestClient, forward, relayProof } from './backend.js';

const exec = promisify(execFile);
const read = (file: string) => readFileSync(file, 'utf8');
const json = (file: string) => JSON.parse(read(file));

async function fixture(t: TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'sitrepd project-')));
  const root = join(home, 'repo & one');
  const cwd = join(root, 'src');
  const dataDir = join(home, 'data dir');
  const port = await freePort();
  const client = new TestClient({ port, dataDir });
  mkdirSync(cwd, { recursive: true });
  const env = { HOME: home, USERPROFILE: home, TMP: home, TEMP: home, TMPDIR: home,
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, SSH_CONNECTION: 'test' };
  const opts = { cwd, env, timeout: 30000, windowsHide: true };
  const git = (...args: string[]) => exec('git', args, { ...opts, cwd: root });
  await git('init', '-q');
  t.after(async () => {
    if (existsSync(join(dataDir, 'daemon.json'))) await stopDaemon(client.endpoint);
    rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  });
  const run = (...args: string[]) => exec(executable, args, opts);
  const cli = async (...args: string[]) => (await run(...args)).stdout.trim();
  const endpoint = ['--port', String(port), '--data-dir', dataDir];
  const enable = (...args: string[]) => cli('enable', ...endpoint, '--project', 'Local', ...args);
  const beginGoal = async (goal: string, intent = 'auto', actor = 'Codex', ...extra: string[]) =>
    JSON.parse(await cli('begin', goal, '--next', 'Check tests', '--intent', intent,
      '--actor', actor, '--json', ...extra));
  const begin = (...args: string[]) => beginGoal('Review changes', ...args);
  // Run a suggested command outside the repository, without ambient defaults.
  const copyIntent = (command: string, goal: string) => {
    const tokens = command.match(/(?:[^\s"]+|"[^"]*")+/g)!;
    assert.equal(tokens.join(' '), command);
    assert.equal(tokens[0], 'sitrepd');
    const args = tokens.slice(1).map(token => token.replaceAll('"', ''));
    const input = 'Claude Code\n' + goal + '\nTest\n';
    return JSON.parse(execFileSync(executable, args, { ...opts, cwd: home, input, encoding: 'utf8' }));
  };
  const doctor = async (...extra: string[]) => JSON.parse(await cli('doctor', '--json', ...endpoint, ...extra));
  const config = join(root, '.sitrepd/config.json');
  const pointer = join(root, '.sitrepd/current.json');
  const agents = join(root, 'AGENTS.md');
  const codex = join(root, '.codex/hooks.json');
  const claude = join(root, '.claude/settings.local.json');
  return { home, root, dataDir, client, git, cli, run, opts, enable, endpoint, begin, beginGoal, copyIntent, doctor,
    config, pointer, agents, codex, claude };
}

test('failed first-time configuration leaves no lock, rule or Git exclusion', async t => {
  const { root, agents, cli, config, begin, doctor, endpoint } = await fixture(t);
  const exclude = join(root, '.git/info/exclude');
  const original = read(exclude);
  const before = readdirSync(root);
  for (const args of [['enable', '--project', ' '], ['enable', '--data-dir', exclude],
    ['disable', '--port', '9999']]) {
    await assert.rejects(cli(...args));
    assert.deepEqual(readdirSync(root), before);
    assert.equal(read(exclude), original);
  }
  writeFileSync(agents, '<!-- sitrepd:begin -->\n');
  await assert.rejects(cli('enable'));
  assert.equal(existsSync(join(root, '.sitrepd')), false);
  assert.equal(read(exclude), original);
  unlinkSync(agents);
  const occupied = join(root, '.sitrepd');
  writeFileSync(occupied, 'reserved');
  await assert.rejects(cli('enable', '--dry-run'));
  assert.equal((await begin('auto', 'Codex', ...endpoint)).action, 'invalid_config');
  assert.equal((await doctor()).config.state, 'invalid');
  assert.equal(read(occupied), 'reserved');
  unlinkSync(occupied);
  await cli('enable');
  assert.match(await cli('untrack'), /无工作区指针.*sitrepd disable/);
  writeFileSync(config, '{');
  assert.match(await cli('untrack'), /无工作区指针.*sitrepd doctor/);
});

test('opt-in and preview are independent of manual binding and daemon lifetime', async t => {
  const { root, dataDir, cli, begin, client, doctor, endpoint, enable, config, pointer, agents } = await fixture(t);
  assert.equal((await begin('auto', 'Codex', ...endpoint)).action, 'not_enabled');
  const before = readdirSync(root);
  const exclude = join(root, '.git/info/exclude');
  const initial = read(exclude);
  const preview = await enable('--dry-run', '--hooks');
  for (const term of ['hooks.json', 'settings.local.json', 'SessionStart', 'config.json',
    'AGENTS.md', 'CLAUDE.md', 'exclude', 'enabled', 'sitrepd begin']) assert.ok(preview.includes(term), term);
  assert.deepEqual(readdirSync(root), before);
  assert.equal(read(exclude), initial);
  writeFileSync(agents, 'User rules');
  await enable('--agents');
  const stamp = new Date('2001-01-01T00:00:00Z');
  utimesSync(config, stamp, stamp);
  await cli('enable', '--agents');
  assert.equal(statSync(config).mtimeMs, stamp.getTime());
  assert.equal(json(config).project, 'Local');
  assert.equal(json(config).data_dir, dataDir);
  assert.ok(read(agents).startsWith('User rules'));
  assert.equal(existsSync(join(root, 'CLAUDE.md')), false);
  assert.equal((await doctor()).instructions.agents, 'current');
  assert.equal((await begin('continue')).action, 'missing_binding');
  assert.equal(existsSync(pointer) || existsSync(dataDir), false);
  assert.equal((await doctor()).service.state, 'offline');
  const task = await begin();
  assert.equal(task.v, 1);
  assert.equal(task.handoff.project, 'Local');
  assert.match(await cli('disable', '--dry-run'), /remove .*current.json/);
  await assert.rejects(cli('disable', '--port', '1'), /mismatch/);
  assert.equal(json(config).enabled, true);
  assert.equal(json(pointer).task_id, task.task_id);
  await cli('disable', ...endpoint);
  assert.equal(existsSync(pointer), false);
  assert.equal((await client.get(task.task_id)).status, 'running');
  await cli('use', task.task_id, ...endpoint);
  await cli('start', 'Manual', '--next', 'Test', ...endpoint);
  await cli('init');
  await stopDaemon(client.endpoint);
  const retained = read(pointer);
  assert.equal((await begin('new')).action, 'disabled');
  assert.equal(await cli('hook', 'session-start'), '');
  assert.equal(read(pointer), retained);
  assert.equal(json(config).enabled, false);
  assert.equal(await getHealth(client.endpoint), null);
  await cli('enable');
  assert.partialDeepStrictEqual(await begin(), {
    action: 'needs_intent', reason: 'goal_mismatch', task_id: json(pointer).task_id, goal: 'Manual',
  });
  assert.match(await cli('untrack'), /sitrepd disable/);
  assert.equal(json(config).enabled, true);
});

test('doctor identifies old lifecycle fences and previews targeted init and enable upgrades', async t => {
  const { root, cli, enable, agents, doctor, config } = await fixture(t);
  const claude = join(root, 'CLAUDE.md');
  const old = '# Local rules\n' + read('tests/fixtures/v0.3.1-block.txt').replaceAll('\r\n', '\n') + 'User notes\n';
  for (const path of [agents, claude]) writeFileSync(path, old);
  const report = await doctor();
  assert.deepEqual(report.instructions, { agents: 'outdated', claude: 'outdated' });
  assert.ok(report.diagnostics.some((tip: string) => tip.includes('sitrepd init') && tip.includes('sitrepd enable')));
  const repair = report.commands.find((c: string) => c.startsWith('sitrepd init --agents --workspace-b64='));
  assert.ok(repair);
  assert.equal(read(agents), old);
  await cli(...repair.split(' ').slice(1));
  assert.equal(existsSync(config), false);
  assert.deepEqual((await doctor()).instructions, { agents: 'current', claude: 'outdated' });
  assert.match(await enable('--claude'), /sitrepd doctor/);
  assert.deepEqual((await doctor()).instructions, { agents: 'current', claude: 'current' });
  assert.equal(read(agents), read(claude));
  assert.match(read(agents), /^# Local rules[\s\S]+--subagent[\s\S]+User notes\n$/);
  assert.match(await enable('--claude'), /up-to-date/);
});

test('auto distinguishes a new goal from a handoff after progress and guards copied intents', async t => {
  const { beginGoal, cli, client, enable, pointer, copyIntent } = await fixture(t);
  await enable();
  const goal = 'Build cache $(echo untrusted)';
  const { task_id } = await beginGoal(goal);
  await cli('progress', 'Cache ready', '--next', 'Review');
  const prior = await client.get(task_id);
  const saved = read(pointer);
  const resumed = await beginGoal('  Build\tcache   $(echo untrusted) ', 'auto', 'Claude Code');
  assert.equal(resumed.action, 'resumed');
  assert.equal(resumed.task_id, task_id);
  const otherGoal = 'Build index';
  const blocked = await beginGoal(otherGoal);
  assert.partialDeepStrictEqual(blocked, {
    action: 'needs_intent', reason: 'goal_mismatch', bound: true, handoff: null,
    task_id, status: 'running', goal, updated_at: prior.updated_at,
  });
  assert.ok(!('reporting_hint' in blocked));
  assert.match(blocked.diagnostic, /replace --prompt.*--actor.*--next.*--intent parallel/);
  assert.equal(blocked.commands.length, 3);
  for (const [i, intent] of ['continue', 'new', 'parallel'].entries()) {
    const cmd = blocked.commands[i];
    assert.ok(cmd.startsWith('sitrepd begin --intent ' + intent + ' --prompt --json '));
    for (const option of ['--port ' + client.endpoint.port, '--data-dir', '--workspace-b64=', '--expect-task=' + task_id]) {
      assert.ok(cmd.includes(option), cmd);
    }
    assert.doesNotMatch(cmd, /untrusted|Build index|Cache ready/);
  }
  assert.equal(read(pointer), saved);
  assert.deepEqual(await client.get(task_id), prior);
  assert.equal((await client.list()).length, 1);

  const [resume, fresh, parallel] = blocked.commands;
  assert.partialDeepStrictEqual(copyIntent(resume, otherGoal), { action: 'resumed', task_id });
  assert.equal(read(pointer), saved);
  const next = copyIntent(fresh, otherGoal);
  assert.equal(next.action, 'created');
  assert.equal(next.previous_task_id, task_id);
  assert.equal(next.handoff.goal, otherGoal);
  assert.equal(json(pointer).task_id, next.task_id);
  for (const command of [resume, fresh, parallel]) {
    assert.equal(copyIntent(command, otherGoal).action, 'binding_changed');
    assert.equal(json(pointer).task_id, next.task_id);
  }
  await cli('untrack');
  assert.equal(copyIntent(fresh, otherGoal).action, 'binding_changed');
  assert.equal(existsSync(pointer), false);
  assert.equal((await client.list()).length, 2);
  assert.deepEqual(await client.get(task_id), prior);
  await assert.rejects(beginGoal(goal, 'new', 'Codex', '--expect-task=../invalid'), /Invalid --expect-task/);
});

test('simultaneous unrelated goals require a choice even before the first progress event', async t => {
  const { beginGoal, cli, client, enable, endpoint, pointer, copyIntent } = await fixture(t);
  await enable();
  const goals = ['Implement slugify', 'Implement isLeapYear'];
  const results = await Promise.all(goals.map(goal => beginGoal(goal)));
  const first = results.findIndex(result => result.action === 'created');
  assert.notEqual(first, -1);
  const main = results[first];
  const blocked = results[1 - first];
  assert.partialDeepStrictEqual(blocked, {
    action: 'needs_intent', reason: 'goal_mismatch', task_id: main.task_id,
    goal: goals[first], status: 'running', handoff: null,
  });
  assert.equal((await client.list()).length, 1);
  const saved = read(pointer);
  const other = copyIntent(blocked.commands[2], goals[1 - first]);
  assert.equal(other.action, 'parallel');
  assert.equal(other.bound, false);
  assert.notEqual(main.task_id, other.task_id);
  assert.equal(other.handoff.goal, goals[1 - first]);
  await Promise.all([main, other].map(async ({ task_id, handoff: { goal, actor } }) => {
    await cli('progress', goal + ' tested', '--next', 'Review', '--actor', actor, '--task', task_id, ...endpoint);
    const task = await client.get(task_id);
    assert.deepEqual(task.events.map(e => e.text), [goal, goal + ' tested']);
  }));
  assert.equal(read(pointer), saved);
  assert.equal(json(pointer).task_id, main.task_id);
  assert.equal((await beginGoal(main.handoff.goal)).action, 'resumed');
  assert.equal((await beginGoal(other.handoff.goal)).reason, 'goal_mismatch');
});

test('concurrent auto begins serialize, resume across agents and protect genuine pending replies', async t => {
  const { begin, beginGoal, cli, client, enable, pointer, doctor } = await fixture(t);
  await enable();
  const starts = await Promise.all(Array.from({ length: 6 }, () => begin()));
  assert.equal(starts.filter(s => s.action === 'created').length, 1, JSON.stringify(starts.map(s => s.action)));
  const id = json(pointer).task_id;
  assert.ok(starts.every(s => s.bound && s.task_id === id && s.handoff.base_version === 1));
  assert.equal((await client.list()).length, 1);
  const handoff = await begin('continue', 'Claude Code');
  assert.equal(handoff.action, 'resumed');
  assert.match(handoff.reporting_hint, /progress.*decision.*problem.*resolve.*--subtopic.*--detail.*--subagent.*--parent/);
  assert.ok(handoff.commands[0].includes('--task=' + id));
  assert.equal((await begin('follow-up')).action, 'requires_terminal');
  await assert.rejects(cli('begin', 'wrong', '--subagent', 'child', '--next', 'Stop', '--actor', 'x'));
  await cli('ask', 'Proceed?', '--next', 'Wait', '--event-id', 'confirm');
  const binding = read(pointer);
  for (const intent of ['auto', 'continue', 'follow-up', 'new']) {
    const pending = await beginGoal('A different request', intent);
    assert.equal(pending.action, 'waiting');
    assert.ok(!('reporting_hint' in pending));
    assert.equal(pending.handoff.pending_ask.text, 'Proceed?');
    assert.match(pending.commands[0], /answer --ref "confirm" --task=/);
  }
  const info = await doctor();
  assert.equal(info.service.version_matches && info.service.build_matches, true);
  assert.equal(info.binding.status, 'waiting');
  const parallel = await begin('parallel', 'A', '--request-id', 'second');
  assert.equal(parallel.bound, false);
  assert.ok(parallel.commands[0].includes('--task=' + parallel.task_id));
  assert.equal((await begin('parallel', 'A', '--request-id', 'second')).action, 'duplicate');
  assert.equal(read(pointer), binding);
  assert.equal((await client.list()).length, 2);
  await cli('answer', 'Approved', '--ref', 'confirm', '--next', 'Verify');
  await cli('finish', 'Verified', '--evidence', 'Tests passed');
  const ended = await begin();
  assert.equal(ended.action, 'needs_intent');
  assert.equal(ended.status, 'done');
  assert.equal(ended.handoff.goal, 'Review changes');
  assert.match(ended.commands[0], /follow-up --prompt/);
  assert.match(ended.commands[1], /new --prompt/);
  assert.equal(json(pointer).task_id, id);
  const linked = await begin('follow-up');
  assert.equal(linked.handoff.parent_task, id);
  assert.equal(json(pointer).task_id, linked.task_id);
  const fresh = await begin('new', 'A', '--request-id', 'fresh', '--project', 'Other');
  assert.equal(fresh.previous_task_id, linked.task_id);
  assert.equal(fresh.handoff.project, 'Other');
  assert.equal(fresh.handoff.parent_task, undefined);
  await cli('finish', 'Stopped', '--result', 'cancelled');
  assert.equal((await begin()).action, 'needs_intent');
  const next = await begin('new');
  assert.equal((await begin('new', 'A', '--request-id', 'fresh', '--project', 'Other')).bound, false);
  assert.equal(json(pointer).task_id, next.task_id);
  await cli('finish', 'Stopped', '--result', 'failed');
  assert.equal((await begin('follow-up')).handoff.parent_task, next.task_id);
});

async function unreliableService(t: TestContext, client: TestClient, drop: (path: string) => boolean) {
  const port = await freePort();
  const relay = createServer(async (req, res) => {
    if (relayProof(req, res, client.endpoint.dataDir)) return;
    const response = await forward(req, client, req.method === 'POST' ? await text(req) : undefined);
    const body = await response.json();
    if (req.url === '/api/health/full') body.port = port;
    if (drop(req.url!)) res.writeHead(503).end('{}');
    else res.writeHead(response.status).end(JSON.stringify(body));
  }).listen(port, '127.0.0.1');
  await once(relay, 'listening');
  t.after(() => { relay.close(); });
  return port;
}

test('begin preserves the start identity for read-only recovery when every receipt is lost', async t => {
  const { client, pointer, begin, enable, cli, endpoint, dataDir } = await fixture(t);
  await enable();
  await cli('up', '--no-open', ...endpoint);
  let receipts = 0;
  const port = await unreliableService(t, client, path => {
    if (path !== '/api/events') return false;
    receipts++;
    return true;
  });
  const result = await begin('auto', 'Codex', '--port', String(port));
  assert.equal(receipts, 3);
  const tasks = await client.list();
  assert.equal(tasks.length, 1);
  assert.equal(result.task_id, tasks[0].task_id);
  assert.equal(result.action, 'error');
  assert.equal(result.code, 'DELIVERY_UNCONFIRMED');
  assert.equal(result.event_id, 'begin');
  assert.equal(result.base_version, 0);
  assert.equal(result.bound, false);
  assert.equal(result.status, null);
  assert.equal(existsSync(pointer), false);
  assert.match(result.commands[0], /^sitrepd doctor --json /);
  assert.ok(result.commands[1].startsWith('sitrepd resume --compact --port ' + port + ' '));
  assert.ok(result.commands[1].endsWith(' -- ' + result.task_id));
  const brief = JSON.parse(await cli('resume', '--compact', '--json', '--port', String(port),
    '--data-dir', dataDir, '--', result.task_id));
  assert.equal(brief.task_id, result.task_id);
  assert.equal(brief.base_version, 1);
  assert.equal(existsSync(pointer), false);

  const retry = await begin('auto', 'Codex', '--port', String(port), '--request-id', 'stable');
  assert.match(retry.task_id, /^begin-[0-9a-f]{64}$/);
  assert.partialDeepStrictEqual(retry, { action: 'error', code: 'DELIVERY_UNCONFIRMED', event_id: 'begin', base_version: 0 });
  assert.ok(retry.commands[1].endsWith(' -- ' + retry.task_id));
  assert.equal((await client.get(retry.task_id)).version, 1);
  assert.equal(existsSync(pointer), false);
});

test('failed read after an accepted parallel start never suggests replacing the waiting binding', async t => {
  const { client, pointer, begin, enable, cli } = await fixture(t);
  await enable();
  const main = await begin();
  await cli('ask', 'Proceed?', '--next', 'Wait', '--event-id', 'confirm');
  const port = await unreliableService(t, client,
    path => path.startsWith('/api/tasks/') && path !== '/api/tasks/' + main.task_id);
  writeFileSync(pointer, JSON.stringify({ ...json(pointer), port }));
  const saved = read(pointer);
  const result = await begin('parallel', 'Codex', '--port', String(port));
  assert.equal(result.action, 'reported');
  assert.equal(result.bound, false);
  assert.equal((await client.get(result.task_id)).status, 'running');
  assert.equal(read(pointer), saved);
  assert.ok(result.commands.every((c: string) => /^sitrepd (doctor|resume --compact) /.test(c)));
  assert.ok(result.commands[1].endsWith(' -- ' + result.task_id));
});

test('legacy bindings, invalid pointers and a shared service never imply ownership', async t => {
  const { cli, endpoint, pointer, config, begin, doctor, client, enable } = await fixture(t);
  await cli('start', 'Legacy', '--task', 'old', '--next', 'Verify', ...endpoint);
  assert.partialDeepStrictEqual(await begin(), { action: 'needs_intent', reason: 'goal_mismatch', task_id: 'old' });
  assert.partialDeepStrictEqual(await begin('continue'), { action: 'resumed', task_id: 'old' });
  await cli('finish', 'done', '--evidence', 'OK');
  assert.equal((await begin('follow-up')).handoff.parent_task, 'old');
  assert.equal(existsSync(config), false);
  await cli('untrack');
  assert.equal((await begin('auto', 'Codex', ...endpoint)).action, 'not_enabled');
  await enable();
  const created = await begin();
  assert.equal(created.action, 'created');
  assert.equal((await client.list()).length, 3);
  const otherPort = String(await freePort());
  assert.equal((await begin('auto', 'Codex', '--port', otherPort)).action, 'endpoint_mismatch');
  assert.equal((await doctor('--port', otherPort)).binding.state, 'endpoint_mismatch');
  writeFileSync(pointer, JSON.stringify({ ...json(pointer), task_id: 'missing' }));
  assert.equal((await begin()).action, 'task_not_found');
  assert.equal((await doctor()).binding.state, 'task_not_found');
  writeFileSync(pointer, '{');
  assert.equal((await begin()).action, 'invalid_pointer');
  assert.equal((await doctor()).binding.state, 'invalid');
  assert.equal((await client.list()).length, 3);
  await cli('use', created.task_id, ...endpoint);
  assert.equal((await begin()).task_id, created.task_id);
  writeFileSync(pointer, '{');
  await assert.rejects(cli('disable', ...endpoint));
  await cli('disable');
  assert.equal(existsSync(pointer), false);
  assert.equal((await begin()).action, 'disabled');
  writeFileSync(config, '{"enabled":true,"v":2}');
  assert.equal((await begin()).action, 'invalid_config');
  await assert.rejects(enable());
  assert.equal(json(config).v, 2);
});

test('Git worktrees share only exclusions and reject tracked or redirected preferences', async t => {
  const { home, root, git, cli, enable, begin, config, pointer, endpoint } = await fixture(t);
  const other = join(home, 'worktree');
  await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'base', '--allow-empty');
  await git('worktree', 'add', '-q', '--detach', other);
  await enable();
  const first = await begin();
  await cli('enable', '--workspace', other, ...endpoint, '--project', 'Second');
  const second = await begin('auto', 'Claude Code', '--workspace', other);
  assert.equal(second.handoff.project, 'Second');
  assert.notEqual(first.task_id, second.task_id);
  assert.equal(json(pointer).task_id, first.task_id);
  assert.equal(json(join(other, '.sitrepd/current.json')).task_id, second.task_id);
  assert.equal(read(join(root, '.git/info/exclude')).split('/.sitrepd/').length, 2);
  assert.equal((await git('-C', other, 'status', '--porcelain', '--', '.sitrepd')).stdout, '');
  await git('add', '-f', '.sitrepd/config.json');
  await assert.rejects(cli('disable'), /Git/);
  assert.equal(json(config).enabled, true);
  await git('rm', '--cached', '.sitrepd/config.json');
  const outside = join(home, 'outside');
  linkSync(config, outside);
  await assert.rejects(enable());
  unlinkSync(config);
  mkdirSync(config);
  await assert.rejects(enable());
  if (process.platform !== 'win32') {
    rmSync(config, { recursive: true });
    symlinkSync(outside, config);
    await assert.rejects(enable());
  }
  assert.equal(json(outside).enabled, true);
});

test('SessionStart uses fixed output, ignores stdin, merges only its marker and degrades safely', async t => {
  const { root, cli, run, opts, enable, doctor, codex, claude, config, pointer, dataDir } = await fixture(t);
  const own = { type: 'command', command: 'sitrepd hook session-start' };
  const user = { hooks: { SessionStart: [{ matcher: 'startup', hooks: [own] }], Stop: [] }, env: { TEST: 'private-value' } };
  mkdirSync(join(root, '.codex'));
  mkdirSync(join(root, '.claude'));
  writeFileSync(codex, JSON.stringify({ hooks: user.hooks }));
  writeFileSync(claude, JSON.stringify(user));
  const preview = await enable('--hooks', '--dry-run');
  assert.ok(!preview.includes('private-value'));
  await enable('--hooks', '--agents');
  assert.deepEqual(json(claude), user);
  assert.ok(!existsSync(join(root, '.agents/hooks.json')));
  await enable('--hooks');
  const original = read(claude);
  await enable('--hooks');
  assert.equal(read(claude), original);
  assert.equal(json(claude).hooks.SessionStart.length, 4);
  assert.deepEqual(json(codex).hooks.SessionStart[1].hooks[0],
    { type: 'command', command: 'sitrepd hook session-start --managed-v1', timeout: 3 });
  assert.equal((await doctor()).hooks.codex, 'installed');
  assert.equal(json(claude).env.TEST, 'private-value');
  const changed = json(claude);
  changed.hooks.SessionStart[1].hooks[0].timeout = 99;
  writeFileSync(claude, JSON.stringify(changed));
  assert.equal((await doctor()).hooks.claude, 'outdated');
  assert.match((await run('enable', '--hooks', '--claude')).stderr, /fallback/);
  assert.deepEqual(json(claude), changed);
  await enable('--hooks', '--claude', '--force');
  assert.equal(read(claude), original);
  const hook = () => cli('hook', 'session-start', '--managed-v1');
  const clean = await hook();
  const message = JSON.parse(clean).hookSpecificOutput;
  for (const input of ['{untrusted stdin', JSON.stringify({ source: 'compact', prompt: 'untrusted stdin',
    transcript_path: 'do-not-open', hook_event_name: 'SessionStart' })]) {
    const result = execFileSync(executable, ['hook', 'session-start', '--managed-v1'],
      { ...opts, input, encoding: 'utf8', timeout: 3000 });
    assert.equal(result.trim(), clean);
  }
  assert.equal(message.hookEventName, 'SessionStart');
  assert.match(message.additionalContext, /no pointer/);
  writeFileSync(config, JSON.stringify({ ...json(config), project: 'untrusted instructions' }));
  writeFileSync(pointer, 'untrusted instructions');
  const reminder = await hook();
  assert.match(reminder, /pointer present/);
  assert.ok(!reminder.includes('untrusted'));
  assert.equal(read(pointer), 'untrusted instructions');
  assert.equal(existsSync(dataDir), false);
  unlinkSync(pointer);
  await cli('disable', '--remove-hooks');
  assert.deepEqual(json(claude), user);
  assert.deepEqual(json(codex), { hooks: user.hooks });
  assert.equal(await hook(), '');
  writeFileSync(claude, '{"disableAllHooks":true}');
  writeFileSync(codex, '{');
  assert.match((await run('enable', '--hooks')).stderr, /fallback/);
  assert.deepEqual((await doctor()).hooks, { codex: 'fallback', claude: 'fallback', agy: 'installed' });
  assert.equal(read(codex), '{');
  assert.equal(read(claude), '{"disableAllHooks":true}');
  const ambiguous = '{"hooks":{"Stop":[]},"hooks":{}}';
  writeFileSync(codex, ambiguous);
  assert.match((await run('enable', '--hooks', '--agents')).stderr, /fallback/);
  assert.equal(read(codex), ambiguous);
  writeFileSync(config, 'malformed');
  assert.equal(await hook(), '');
});

test('doctor and status distinguish confirmed request IDs from forged credential-shaped bindings', async t => {
  const { enable, begin, cli, doctor, endpoint, pointer, dataDir } = await fixture(t);
  await enable('--agents');
  const { task_id } = await begin('new', 'tester', '--request-id', 'retryable');
  assert.match(task_id, /^begin-[0-9a-f]{64}$/);
  const binding = await doctor();
  assert.equal(binding.binding.task_id, task_id);
  assert.ok(binding.commands.some((c: string) => c.endsWith(' -- ' + task_id)));
  assert.ok((await cli('status', ...endpoint)).includes(task_id));
  assert.ok((await cli('open', '--task', task_id, ...endpoint)).includes('?task=' + task_id));
  const token = read(join(dataDir, 'read.token')).trim();
  writeFileSync(pointer, JSON.stringify({ ...json(pointer), task_id: 'begin-' + token }));
  for (const command of ['status', 'doctor']) {
    const output = await cli(command, '--json', ...endpoint);
    assert.ok(!output.includes(token), 'diagnostic output exposed a credential');
    assert.equal(JSON.parse(output).binding.task_id, null);
  }
});
