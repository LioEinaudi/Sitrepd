import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { text } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { cliName, executable, startService, TestClient, getHealth, stopDaemon } from './backend.js';

const run = promisify(execFile);

async function workspace(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sitrepd cli-')));
  const dir = join(root, 'project');
  const sub = join(dir, 'nested');
  const dataDir = join(root, 'service');
  await mkdir(sub, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root,
    SSH_CONNECTION: 'test' };
  await run('git', ['init', '-q'], { cwd: dir, env, windowsHide: true });
  const session = (task?: string, endpoint?: { port: number; dataDir?: string }) => async (...args: string[]) => {
    const { stdout, stderr } = await run(executable, args,
      { cwd: sub, env: { ...env, SITREPD_TASK: task, SITREPD_PORT: endpoint?.port.toString(),
        SITREPD_DATA_DIR: endpoint?.dataDir }, windowsHide: true, timeout: 15000 });
    assert.equal(stderr, '');
    return stdout.trim();
  };
  const pointer = async () => JSON.parse(await readFile(join(dir, '.sitrepd', 'current.json'), 'utf8'));
  return { cli: session(), session, root, dir, dataDir, pointer, env };
}

test('semantic CLI creates a managed task, replays exact events and hands off open and dropped paths', async t => {
  const { cli, dir, dataDir, pointer } = await workspace(t);
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const client = new TestClient({ dataDir, port });
  const endpoint = ['--data-dir', dataDir, '--port', String(port)];
  await writeFile(join(dir, '.gitignore'), '*.tmp\n');
  try {
    await assert.rejects(cli('start', '缺少下一步', ...endpoint), /INVALID_EVENT/);
    assert.equal(await getHealth(client.endpoint), null);
    const output = await cli('start', '完善文档', '--workspace', dir, '--actor', 'main', '--subtopic', '目录',
      '--event-id', 'first', '--next', '检查链接', '--open', ...endpoint);
    const { task_id } = JSON.parse(output.split('\n')[0]);
    assert.match(task_id, /^project-[a-f0-9]+$/);
    assert.ok(output.includes(client.dashboard(task_id)) && output.includes('ssh -N -L'));
    assert.deepEqual(await pointer(), { task_id, actor: 'main', subtopic: '目录', port, data_dir: dataDir });
    assert.equal(await readFile(join(dir, '.gitignore'), 'utf8'), '*.tmp\n');
    assert.match(await readFile(join(dir, '.git/info/exclude'), 'utf8'), /^\/\.sitrepd\/$/m);
    await assert.rejects(cli('progress', '过期', '--base-version', '0', '--next', '继续'), /VERSION_CONFLICT/);
    await assert.rejects(cli('progress', '多余证据', '--evidence', 'x', '--next', '继续'), /INVALID_EVENT/);
    await assert.rejects(cli('problem', '空路径', '--files', 'a,,b', '--next', '继续'), /INVALID_EVENT/);
    const problem = ['problem', '两条链接失效', '--next', '更换跳转方式', '--event-id', 'broken'];
    assert.equal(JSON.parse(await cli(...problem)).seq, 2);
    await cli('decision', '使用标题跳转', '--parent', 'broken', '--event-id', 'title',
      '--files', 'tools/title.ts', '--next', '回放');
    const duplicate = JSON.parse(await cli(...problem));
    assert.deepEqual(duplicate, { task_id, event_id: 'broken', seq: 2, version: 3, duplicate: true });
    await assert.rejects(cli('problem', '更换内容', ...problem.slice(2)), /EVENT_ID_CONFLICT/);
    await cli('progress', '文章同名导致误跳', '--parent', 'title', '--outcome', 'dropped',
      '--detail', 'HTTP 200 但 ID 不符', '--files', 'reports/a.csv, reports/b.csv', '--next', '按编号查找');
    const brief = await cli('resume');
    for (const fragment of ['base_version=4', 'Dropped Dead-Ends', '两条链接失效', '文章同名导致误跳',
      'tools/title.ts', 'HTTP 200 但 ID 不符', '--ref broken', '按编号查找']) assert.ok(brief.includes(fragment), fragment);
    const data = JSON.parse(await cli('brief', '--json'));
    assert.deepEqual(data.dropped[0].files, ['tools/title.ts', 'reports/a.csv', 'reports/b.csv']);
    assert.equal(data.open_problems[0].event_id, 'broken');
    await cli('resolve', '按编号跳转', '--ref', 'broken', '--evidence', '2/2 链接正常', '--next', '确认发布时间');
    await cli('ask', '现在发布吗', '--event-id', 'publish', '--next', '等待确认');
    await assert.rejects(cli('progress', '绕过确认', '--next', '继续'), /WAITING_FOR_ANSWER/);
    await cli('answer', '已获确认', '--ref', 'publish', '--next', '发布');
    await assert.rejects(cli('finish', '缺少依据'), /INVALID_EVENT/);
    await cli('finish', '交付完成', '--evidence', '发布后复测通过', '--files', 'docs/index.md');
    const state = await client.get(task_id);
    assert.equal(state.version, 8);
    assert.equal(state.status, 'done');
    assert.equal(state.last_event.actor, 'main');
    assert.deepEqual(state.last_event.files, ['docs/index.md']);
    assert.match(await cli('resume'), /2\/2 链接正常/);
    await cli('down', ...endpoint);
  } finally {
    if (await getHealth(client.endpoint)) await stopDaemon(client.endpoint);
  }
});

test('start groups tasks by project, preserves explicit retries and hands off project ancestry', async t => {
  const { cli, dataDir, pointer } = await workspace(t);
  const service = await startService({ port: 0, dataDir });
  try {
    const { port } = service;
    const endpoint = ['--port', String(port), '--data-dir', dataDir];
    const start = (id: string, ...args: string[]) => cli('start', id, '--task', id,
      '--event-id', 'init', '--next', '验收', ...endpoint, ...args);
    const project = '帮助中心重构';
    await start('legacy');
    await start('baseline', '--project', project, '--subtopic', '盘点', '--actor', 'writer');
    assert.equal((await pointer()).project, project);
    await start('release', '--parent-task', 'baseline');
    assert.deepEqual(await pointer(), { task_id: 'release', project, actor: 'agent', port, data_dir: dataDir });
    await cli('progress', '发布完成', '--subtopic', '回归', '--next', '检查');
    assert.partialDeepStrictEqual(JSON.parse(await cli('resume', '--json')), {
      project, parent_task: 'baseline', subtopic: '回归', base_version: 2,
    });
    const brief = await cli('brief');
    assert.match(brief, /项目 · 帮助中心重构/);
    assert.match(brief, /父任务 · baseline/);
    assert.match(brief, /当前阶段 · 回归/);
    await assert.rejects(cli('progress', '追加', '--project', 'other', '--next', '继续'), /--project/);
    await assert.rejects(cli('progress', '追加', '--parent-task', 'baseline', '--next', '继续'), /--parent-task/);
    await assert.rejects(start('invalid', '--parent-task', 'baseline', '--project', 'other'), /INVALID_PARENT_TASK/);
    assert.equal((await pointer()).task_id, 'release');
    await start('new', '--project', 'other');
    assert.equal((await pointer()).project, 'other');
    const retry = await start('release', '--parent-task', 'baseline');
    assert.equal(JSON.parse(retry.split('\n')[0]).duplicate, true);
    assert.equal((await pointer()).project, project);
    await assert.rejects(start('release', '--project', 'other', '--parent-task', 'baseline'), /EVENT_ID_CONFLICT/);
    assert.equal(JSON.parse((await start('legacy')).split('\n')[0]).duplicate, true);
    assert.equal((await pointer()).project, undefined);
    await cli('use', 'release');
    assert.equal((await pointer()).project, project);
    await cli('use', 'legacy');
    assert.equal((await pointer()).project, undefined);
    assert.doesNotMatch(await cli('resume'), /- (项目|父任务) ·/);
  } finally {
    await service.close();
  }
});

test('new starts inherit only the project on the selected service and can replace malformed bindings', async t => {
  const { cli, dir, dataDir, pointer } = await workspace(t);
  const service = await startService({ port: 0, dataDir });
  try {
    const start = (...args: string[]) => cli('start', '迁移', '--next', '验收',
      '--data-dir', dataDir, '--port', String(service.port), ...args);
    await start('--project', 'docs');
    await start();
    const data = await pointer();
    assert.equal(data.project, 'docs');
    const path = join(dir, '.sitrepd', 'current.json');
    for (const invalid of [JSON.stringify({ ...data, port: service.port === 5180 ? 5181 : 5180 }),
      JSON.stringify({ ...data, data_dir: join(dataDir, 'other') }), '{bad']) {
      await writeFile(path, invalid);
      await start();
      assert.equal((await pointer()).project, undefined);
    }
  } finally {
    await service.close();
  }
});

async function trackedWorkspace(t: TestContext) {
  const ws = await workspace(t);
  const service = await startService({ port: 0, dataDir: ws.dataDir });
  const client = new TestClient({ port: service.port, dataDir: ws.dataDir });
  const report = (...args: string[]) => ws.cli(...args, '--port', String(service.port), '--data-dir', ws.dataDir);
  return { ...ws, service, client, report };
}

test('CLI sessions pin parallel reports despite a shared binding changing under them', async t => {
  const { session, report, pointer, service, client } = await trackedWorkspace(t);
  try {
    const start = (id: string, ...args: string[]) => report('start', id, '--task', id, '--next', '核对', ...args);
    await start('scratch', '--no-bind');
    await assert.rejects(pointer(), { code: 'ENOENT' });
    assert.match(await start('primary', '--event-id', 'dispatch'), /--task=primary|SITREPD_TASK=primary/);
    const original = await pointer();
    const pinned = session('primary', client.endpoint);
    const detached = await start('experiment', '--no-bind');
    assert.equal(JSON.parse(detached.split('\n')[0]).task_id, 'experiment');
    assert.match(detached, /--task[ =]experiment/);
    assert.deepEqual(await pointer(), original);

    assert.match(await start('review'), /primary.*--no-bind/);
    await report('ask', '是否发布', '--next', '等待决定');
    assert.match(await start('release'), /review.*--no-bind/);
    const current = await pointer();
    assert.equal(current.task_id, 'release');
    const progress = ['progress', '核对通过', '--next', '汇总'];
    const replies = await Promise.all([
      pinned(...progress, '--subagent', 'links', '--parent', 'dispatch'),
      session('experiment', client.endpoint)(...progress, '--subtopic', '新阶段'),
      report(...progress),
    ]);
    assert.deepEqual(replies.map(line => JSON.parse(line).task_id), ['primary', 'experiment', 'release']);
    assert.equal(JSON.parse(await pinned('resume', '--json')).task_id, 'primary');
    assert.equal(JSON.parse(await pinned('resume', 'release', '--json')).task_id, 'release');
    assert.equal(JSON.parse(await pinned(...progress, '--task', 'experiment')).task_id, 'experiment');
    assert.deepEqual(await pointer(), current, 'a different task must not write its phase to the binding');

    const invalid = session('invalid id', client.endpoint);
    assert.equal(JSON.parse(await invalid(...progress, '--task', 'primary')).task_id, 'primary');
    await assert.rejects(invalid(...progress), /SITREPD_TASK|task_id/);
    await assert.rejects(report(...progress, '--subagent', 'unbound'), /--task.*SITREPD_TASK/);
    assert.equal((await client.get('release')).version, 2);
  } finally {
    await service.close();
  }
});

test('pinned reports ignore the service and author of a same-ID workspace binding', async t => {
  const { root, cli, session, report, pointer, service, client } = await trackedWorkspace(t);
  // Model service A's defaults using a temporary home and an ephemeral port.
  // Only the port is configured, so inheriting B's data directory must fail.
  const dataDir = join(root, '.local', 'share', 'sitrepd');
  const a = await startService({ port: 0, dataDir });
  try {
    const task = 'shared';
    const first = new TestClient({ port: a.port, dataDir });
    const explicit = session(undefined, { port: a.port });
    const pinned = session(task, { port: a.port });
    await explicit('start', '服务 A', '--task', task, '--no-bind', '--next', '检查');
    const start = await report('start', '服务 B', '--task', task, '--actor', 'owner', '--subtopic', 'B', '--next', '检查');
    const binding = await pointer();
    for (const output of [start, await cli('resume')]) {
      assert.match(output, /SITREPD_PORT/);
      assert.match(output, /SITREPD_DATA_DIR/);
    }
    await explicit('progress', '参数固定', '--task', task, '--next', '复核');
    await pinned('progress', '环境固定', '--subtopic', 'A', '--next', '汇总');
    assert.equal(JSON.parse(await pinned('resume', '--json')).goal, '服务 A');
    const events = (await first.get(task)).events.slice(1);
    assert.deepEqual(events.map(e => [e.actor, e.text, e.subtopic]), [
      ['agent', '参数固定', undefined], ['agent', '环境固定', 'A'],
    ]);
    assert.equal((await client.get(task)).version, 1);
    assert.deepEqual(await pointer(), binding);

    // Explicit endpoint flags override the environment. An exact match
    // allows stage synchronization but still doesn't supply a pinned actor.
    await pinned('progress', '显式选 B', '--port', String(service.port), '--data-dir', binding.data_dir,
      '--subtopic', '验收', '--next', '检查');
    assert.deepEqual(await pointer(), { ...binding, subtopic: '验收' });
    assert.equal((await client.get(task)).last_event.actor, 'agent');
    await cli('progress', '按绑定续报', '--next', '汇总');
    assert.equal((await client.get(task)).last_event.actor, 'owner');
    assert.equal((await first.get(task)).version, 3);
  } finally {
    await Promise.all([a.close(), service.close()]);
  }
});

test('event retries recover the original actor after rebinding even with a pinned version and stage', async t => {
  const { report, service, client } = await trackedWorkspace(t);
  try {
    await report('start', '检查', '--task', 'retry', '--actor', 'codex', '--subtopic', '复核', '--next', '执行');
    const event = ['progress', '验证通过', '--event-id', 'verified', '--next', '提交'];
    await report(...event);
    await report('use', 'retry', '--actor', 'claude-code');
    await report('progress', '已交接', '--subtopic', '发布', '--next', '上线');
    const before = await client.get('retry');
    assert.deepEqual(before.events.map(e => e.actor), ['codex', 'codex', 'claude-code']);
    const fixed = ['--base-version', '1', '--subtopic', '复核'];
    for (const args of [[], fixed]) {
      assert.partialDeepStrictEqual(JSON.parse(await report(...event, ...args)), { seq: 2, version: 3, duplicate: true });
    }
    await assert.rejects(report(...event, ...fixed, '--actor', 'claude-code'), /409 EVENT_ID_CONFLICT/);
    assert.deepEqual(await client.get('retry'), before);
  } finally {
    await service.close();
  }
});

test('missing --parent is advisory and leaves the receipt and stored event intact', async t => {
  const { report, service, env, dir, dataDir, client } = await trackedWorkspace(t);
  try {
    await report('start', 'Review', '--task', 'audit', '--event-id', 'dispatch', '--next', 'Test');
    const submit = (...args: string[]) => run(executable, ['progress', 'Checked', '--next', 'Verify',
      '--task', 'audit', '--subagent', 'qa', '--port', String(service.port), '--data-dir', dataDir, ...args],
      { cwd: dir, env, windowsHide: true, timeout: 15000 });
    for (const [i, args] of [[], ['--json'], ['--json', '--parent', 'dispatch']].entries()) {
      const { stdout, stderr } = await submit(...args);
      assert.partialDeepStrictEqual(JSON.parse(stdout), { task_id: 'audit', seq: i + 2, duplicate: false });
      if (i < 2) assert.match(stderr, /--subagent.*--parent/);
      else assert.equal(stderr, '');
    }
    const task = await client.get('audit');
    assert.equal(task.version, 4);
    assert.deepEqual(task.events.slice(1).map(e => 'parent_id' in e && e.parent_id), [false, false, 'dispatch']);
  } finally {
    await service.close();
  }
});

test('a branch resolve without an explicit outcome is adopted and no longer active', async t => {
  const { report, service } = await trackedWorkspace(t);
  try {
    await report('start', '检查链接', '--task', 'links', '--event-id', 'dispatch', '--next', '核对');
    const branch = ['--task', 'links', '--subagent', 'worker'];
    await report('problem', '链接失效', '--event-id', 'broken', '--parent', 'dispatch', '--next', '修复', ...branch);
    await report('resolve', '链接已恢复', '--event-id', 'fixed', '--ref', 'broken', '--evidence', 'HTTP 200',
      '--parent', 'broken', '--next', '汇总', ...branch);
    const brief = JSON.parse(await report('resume', '--json'));
    assert.partialDeepStrictEqual(brief.adopted, [{ events: [{ event_id: 'fixed', subagent: 'worker' }] }]);
    assert.deepEqual(brief.active_subagents, []);
    const markdown = await report('resume');
    assert.match(markdown, /Adopted[\s\S]*链接已恢复/);
    assert.doesNotMatch(markdown, /Active Sub-Agents/);
  } finally {
    await service.close();
  }
});

test('CLI refuses branch attempts to finish, ask or answer without moving the task cursor', async t => {
  const { report, service, client } = await trackedWorkspace(t);
  try {
    await report('start', '检查报告', '--task', 'owner', '--next', '复核');
    const deny = async (...args: string[]) => {
      const before = await client.get('owner');
      await assert.rejects(report(...args, '--task', 'owner', '--subagent', 'reviewer'), /403.*SUBAGENT_FORBIDDEN/);
      assert.deepEqual(await client.get('owner'), before);
    };
    await deny('finish', '已完成', '--evidence', '检查通过');
    await deny('ask', '现在发布吗', '--next', '等待答复');
    await report('ask', '现在发布吗', '--event-id', 'publish', '--next', '等待答复');
    await deny('answer', '同意', '--ref', 'publish', '--next', '发布');
  } finally {
    await service.close();
  }
});

test('handoff preserves main phase, next, authors and verification details after a late branch report', async t => {
  const { report, dir, pointer, service, client } = await trackedWorkspace(t);
  try {
    await report('start', '验证发布', '--task', 'release', '--actor', 'codex', '--project', 'site',
      '--subtopic', '阶段A', '--next', '运行测试');
    const initial = await pointer();
    const verification = ['progress', '回归通过', '--event-id', 'tests', '--actor', 'codex', '--detail', '28/28 tests passed',
      '--subtopic', '阶段B', '--next', '交接'];
    await report(...verification);
    assert.deepEqual(await pointer(), { ...initial, subtopic: '阶段B' });

    // Simulate another checkout with an older binding. The service knows the current stage.
    await writeFile(join(dir, '.sitrepd', 'current.json'), JSON.stringify(initial));
    const review = ['progress', '复核完毕', '--event-id', 'review', '--actor', 'claude-code', '--next', '主干验收'];
    await report(...review);
    assert.equal((await client.get('release')).last_event.subtopic, '阶段B');
    await report('use', 'release');
    const binding = await pointer();
    assert.equal(binding.subtopic, '阶段B');
    await report('progress', '检查外链', '--task', 'release', '--actor', 'worker', '--event-id', 'probe',
      '--subagent', 'links', '--parent', 'review', '--subtopic', '阶段A', '--next', '分支重试');
    assert.deepEqual(await pointer(), binding);
    const main = { actor: 'claude-code', next: '主干验收', subtopic: '阶段B', version: 4 };
    assert.partialDeepStrictEqual(await client.get('release'), main);
    const data = JSON.parse(await report('resume', '--json'));
    const milestones = [
      { seq: 2, event_id: 'tests', actor: 'codex', detail: '28/28 tests passed' },
      { seq: 3, event_id: 'review', actor: 'claude-code' },
    ];
    assert.partialDeepStrictEqual(data, {
      ...main, adopted: [{ subtopic: '阶段B', events: milestones }], recent: milestones,
      active_subagents: [{ subagent: 'links', event_id: 'probe', actor: 'worker', text: '检查外链', next: '分支重试' }],
    });
    const markdown = await report('resume');
    for (const fragment of ['当前阶段 · 阶段B', 'by codex', '28/28 tests passed', 'by claude-code',
      'Active Sub-Agents', 'probe', '检查外链', '分支重试', '--task=release']) {
      assert.ok(markdown.includes(fragment), fragment);
    }
    assert.match(markdown, /当前下一步（Next）\n主干验收/);

    await report('progress', '开始验收', '--subtopic', '阶段C', '--next', '发布');
    for (const retry of [verification, review]) assert.equal(JSON.parse(await report(...retry)).duplicate, true);
    assert.equal((await pointer()).subtopic, '阶段C');
    assert.equal((await client.get('release')).version, 5);
    await report('progress', '核验', '--base-version', '5', '--task', 'release', '--actor', 'tester',
      '--workspace', dir, '--next', '提交');
    assert.equal((await client.get('release')).last_event.subtopic, '阶段C');
  } finally {
    await service.close();
  }
});

test('untrack removes only the validated binding, preserving history and neighboring files', async t => {
  const { cli, dir, pointer, report, client, service } = await trackedWorkspace(t);
  try {
    await report('start', '整理指南', '--task', 'guide', '--next', '检查目录');
    await report('progress', '目录已核对', '--next', '检查链接');
    const before = await client.get('guide');
    const neighbor = join(dir, '.sitrepd', 'keep.txt');
    await writeFile(neighbor, 'keep');
    await writeFile(join(dir, 'AGENTS.md'), 'project rules');
    assert.equal((await pointer()).task_id, 'guide');
    const message = await cli('untrack', '--workspace', join(dir, 'nested'));
    assert.match(message, /持续追踪已关闭/);
    assert.match(message, /历史.*保留/);
    assert.match(message, /不再自动上报/);
    await assert.rejects(pointer(), { code: 'ENOENT' });
    assert.match(await cli('untrack'), /当前工作区未开启持续追踪/);
    assert.equal(await readFile(neighbor, 'utf8'), 'keep');
    assert.equal(await readFile(join(dir, 'AGENTS.md'), 'utf8'), 'project rules');
    assert.deepEqual(await client.get('guide'), before);
  } finally {
    await service.close();
  }
});

test('resume hands the same running task to another actor and preserves pending questions', async t => {
  const { pointer, report, client, service } = await trackedWorkspace(t);
  try {
    await report('start', '迁移文档', '--task', 'move', '--actor', 'codex', '--next', '选择新链接');
    await report('decision', '标题不唯一', '--outcome', 'dropped', '--next', '验证编号');
    const running = await report('resume');
    assert.match(running, /--actor/);
    assert.match(running, /标题不唯一/);
    assert.doesNotMatch(running, /sitrepd start/);
    assert.partialDeepStrictEqual(JSON.parse(await report('brief', '--json')), {
      task_id: 'move', ended: false, follow_up_hint: null, status: 'running', base_version: 2,
    });
    await report('progress', '按编号验证通过', '--actor', 'claude-code', '--next', '确认上线');
    const task = await client.get('move');
    assert.equal(task.status, 'running');
    assert.deepEqual(task.events.map(e => e.actor), ['codex', 'codex', 'claude-code']);
    assert.equal((await pointer()).task_id, 'move');
    await report('ask', '现在上线吗？', '--event-id', 'when', '--actor', 'claude-code', '--next', '等待确认');
    const waiting = await report('brief');
    assert.match(waiting, /--actor/);
    assert.match(waiting, /--ref when/);
    assert.doesNotMatch(waiting, /sitrepd start/);
    assert.partialDeepStrictEqual(JSON.parse(await report('resume', '--json')), {
      status: 'waiting', pending_ask: { event_id: 'when' }, ended: false, follow_up_hint: null,
    });
  } finally {
    await service.close();
  }
});

function copyCommand(command: string) {
  const tokens = command.match(/(?:[^\s"]+|"[^"]*")+/g)!;
  assert.equal(tokens.join(' '), command);
  assert.equal(tokens[0], cliName);
  return tokens.slice(1).map(token => token.replaceAll('"', ''));
}

test('begin pins the caller, not the workspace author, and prompt strips only a stream BOM', async t => {
  const { client, report, dir, root, env, pointer, service } = await trackedWorkspace(t);
  try {
    const send = async (args: string[], input: string) => {
      const child = run(executable, args, {
        cwd: root, env: { ...env, SITREPD_TASK: 'unrelated' }, windowsHide: true, timeout: 15000,
      });
      child.child.stdin!.end(input);
      return JSON.parse((await child).stdout);
    };
    await report('enable');
    const begun = await send(['begin', '--workspace', dir, '--prompt', '--json'], '\uFEFFClaude Code\r\nReview\r\nInspect\r\n');
    assert.equal(begun.action, 'created');
    assert.equal(begun.handoff.prompt_actor, 'Claude Code');
    assert.match(begun.commands[0], /--actor "Claude Code"/);
    assert.equal(begun.commands[0], begun.handoff.handoff_command);
    const id = begun.task_id;
    assert.equal((await pointer()).actor, 'Claude Code');
    await send(copyCommand(begun.commands[0]), '\uFEFFpassed\nrecheck\n');
    const caller = '-qa "$name" \\ $(test)';
    const resumed = JSON.parse(await report('begin', 'Review', '--actor=' + caller, '--next', 'inspect', '--json'));
    assert.equal(resumed.action, 'resumed');
    assert.equal(resumed.handoff.actor, 'Claude Code');
    assert.equal(resumed.handoff.prompt_actor, caller);
    assert.match(resumed.commands[0], /--actor-b64=/);
    assert.ok(!resumed.commands[0].includes('$'));
    await send(copyCommand(resumed.commands[0]), 'checked\nask\n');
    await report('ask', 'Which option?', '--actor', 'lead', '--next', 'wait');
    const waiting = JSON.parse(await report('begin', 'Review', '--actor', 'next', '--next', 'wait', '--json'));
    assert.match(waiting.commands[0], /answer .*--actor "next"/);
    await send(copyCommand(waiting.commands[0]), 'option 1\nverify\n');
    const brief = JSON.parse(await report('resume', id, '--compact', '--actor', 'qa', '--json'));
    await send(copyCommand(brief.handoff_command), 'verified\nreview\n');
    const ordinary = JSON.parse(await report('resume', id, '--compact', '--json'));
    assert.doesNotMatch(ordinary.handoff_command, /--actor/);
    await assert.rejects(send(copyCommand(ordinary.handoff_command), '\uFEFF\ntext\nnext\n'));
    await send(copyCommand(ordinary.handoff_command), '\uFEFFreviewer\nkeep\uFEFFthis\nreview\n');
    assert.deepEqual((await client.get(id)).events.map(e => [e.actor, e.text]), [
      ['Claude Code', 'Review'], ['Claude Code', 'passed'], [caller, 'checked'], ['lead', 'Which option?'],
      ['next', 'option 1'], ['qa', 'verified'], ['reviewer', 'keep\uFEFFthis'],
    ]);
    assert.equal((await pointer()).actor, 'Claude Code');
  } finally {
    await service.close();
  }
});

async function compactWorkspace(t: TestContext) {
  const ws = await trackedWorkspace(t);
  const { report, root, dir, env, service, dataDir } = ws;
  const checkLocation = (command: string) => {
    for (const option of [`--port ${service.port}`, `--data-dir "${dataDir}"`, `--workspace "${dir}"`]) {
      assert.ok(command.includes(option), `${option} missing from ${command}`);
    }
  };
  const action = async (status: string, id?: string) => {
    const args = ['resume', ...(id ? [id] : []), '--compact', '--workspace', dir];
    const [markdown, json] = await Promise.all([report(...args), report(...args, '--json')]);
    const body = markdown.replace(/^> /gm, '');
    assert.equal(body.match(/^```/gm)?.length, 2, 'one executable block');
    const command = body.match(new RegExp('^```sh\\r?\\n(' + cliName + ' .+)\\r?\\n```$', 'm'))?.[1];
    assert.ok(command, markdown);
    checkLocation(command);
    const brief = JSON.parse(json);
    assert.equal(brief.status, status);
    if (id) {
      assert.equal(brief.follow_up_hint, null);
      assert.match(command, new RegExp('^' + cliName + ' resume .*--full'));
    } else {
      assert.match(command, / --prompt\b/);
      assert.doesNotMatch(command, /[<>]/);
      assert.equal(command, brief.handoff_command ?? brief.follow_up_hint.command);
      if (brief.ended) {
        assert.ok(command.includes(`--project "${brief.project}"`));
        assert.ok(command.includes(`--parent-task "${brief.task_id}"`));
        const untrack = brief.follow_up_hint.untrack_command;
        assert.match(untrack, new RegExp('^' + cliName + ' untrack '));
        assert.ok(markdown.includes(untrack));
        checkLocation(untrack);
      } else {
        assert.ok(command.includes(`--task=${brief.task_id}`));
      }
    }
    // Exercise the printed arguments verbatim, without passing report text to
    // a shell. Use a different cwd and no service settings in the environment.
    const argv = copyCommand(command);
    return async (input = '') => {
      const child = run(executable, argv, {
        cwd: root, env: { ...env, SITREPD_TASK: brief.ended ? brief.task_id : 'other' },
        windowsHide: true, timeout: 15000,
      });
      child.child.stdin!.end(input);
      return (await child).stdout;
    };
  };
  return { ...ws, action };
}

test('compact progress and answer commands require real input and pin the original task and ask', async t => {
  const { report, client, service, action } = await compactWorkspace(t);
  try {
    await report('start', '文档迁移', '--task', 'move', '--next', '验证链接');
    const progress = await action('running');
    await assert.rejects(progress('reviewer\n链接正常\n'), { code: 1 }); // EOF before the next step
    assert.equal((await client.get('move')).version, 1);
    await progress('reviewer\n链接正常\n确认时间\n');
    assert.partialDeepStrictEqual((await client.get('move')).last_event, {
      type: 'progress', actor: 'reviewer', text: '链接正常', next: '确认时间',
    });
    await report('ask', '何时上线？', '--event-id', 'publish', '--next', '等待确认');
    const answer = await action('waiting');
    await assert.rejects(answer('owner\n  \n发布\n'), { code: 1 });
    assert.partialDeepStrictEqual(await client.get('move'), { status: 'waiting', version: 3 });
    await answer('owner\n明天上午\n准备发布\n');
    assert.partialDeepStrictEqual(await client.get('move'), {
      status: 'running', version: 4,
      last_event: { type: 'answer', ref: 'publish', actor: 'owner', text: '明天上午', next: '准备发布' },
    });
  } finally {
    await service.close();
  }
});

test('compact refuses to generate a command for an unverified service directory', async t => {
  const { cli, report, service, client } = await trackedWorkspace(t);
  try {
    await report('start', '独立任务', '--no-bind', '--task', 'solo', '--next', '继续');
    const port = String(service.port);
    assert.match(await cli('resume', 'solo', '--port', port), /独立任务/);
    await assert.rejects(cli('resume', 'solo', '--compact', '--port', port), /--data-dir/);
    const { handoff_command } = JSON.parse(await report('resume', 'solo', '--compact', '--json'));
    assert.ok(handoff_command.includes(`--port ${port}`));
    assert.ok(handoff_command.includes(`--data-dir "${client.endpoint.dataDir}"`));
    assert.equal((await client.get('solo')).version, 1);
  } finally {
    await service.close();
  }
});

test('compact follow-ups run with stale pins for all terminal states while historical lookups stay read-only', async t => {
  const { report, pointer, client, service, action } = await compactWorkspace(t);
  try {
    const project = '文档 QA';
    await report('start', '检查文档', '--task', 'draft', '--project', project, '--next', '核对');
    for (const status of ['done', 'failed', 'cancelled']) {
      const { task_id } = await pointer();
      await report('finish', '结束检查', '--result', status, '--evidence', '已复核');
      const start = await action(status);
      if (status === 'done') {
        await assert.rejects(start(' \n更新文档\n校对\n'), { code: 1 });
        assert.equal((await pointer()).task_id, task_id);
      }
      await start('author\n更新文档\n校对\n');
      const next = await pointer();
      assert.notEqual(next.task_id, task_id);
      assert.partialDeepStrictEqual(await client.get(next.task_id), {
        status: 'running', actor: 'author', goal: '更新文档', next: '校对', project, parent_task: task_id,
      });
      assert.equal((await client.get(task_id)).version, 2);
    }
    const before = await pointer();
    const history = await action('done', 'draft');
    assert.match(await history(), /检查文档/);
    assert.deepEqual(await pointer(), before);
    assert.equal((await client.list()).length, 4);
  } finally {
    await service.close();
  }
});

test('compact commands round-trip special paths, project text and leading dashes as data', async t => {
  const { root, cli, env } = await workspace(t);
  const workspacePath = join(root, 'docs $(work)');
  const dataDir = join(root, 'data %TEMP%');
  await mkdir(workspacePath);
  const service = await startService({ port: 0, dataDir });
  try {
    const client = new TestClient({ port: service.port, dataDir });
    const opts = ['--port', String(service.port), '--data-dir', dataDir, '--workspace', workspacePath];
    const project = 'notes "$(sample)"\n```sh';
    await cli('start', '本期整理', '--task=-old', '--project', project, '--next', '检查', ...opts);
    await cli('finish', '已完成', '--evidence', '核对通过', ...opts);
    const brief = JSON.parse(await cli('resume', '--compact', '--json', '--workspace', workspacePath));
    const { command, untrack_command } = brief.follow_up_hint;
    for (const line of [command, untrack_command, brief.full_command]) {
      assert.doesNotMatch(line, /sample|%TEMP%|\$|[<>\r\n`]/);
      assert.match(line, /--workspace-b64=/);
      assert.match(line, /--data-dir-b64=/);
    }
    const invoke = (line: string) => run(executable, copyCommand(line), {
      env, cwd: root, timeout: 15000, windowsHide: true,
    });
    assert.match((await invoke(brief.full_command)).stdout, /本期整理/);
    const child = invoke(command);
    child.child.stdin!.end('editor\n下一期整理\n编目\n');
    await child;
    const pointer = join(workspacePath, '.sitrepd', 'current.json');
    const { task_id } = JSON.parse(await readFile(pointer, 'utf8'));
    assert.partialDeepStrictEqual(await client.get(task_id), { project, parent_task: '-old', actor: 'editor' });
    await invoke(untrack_command);
    await assert.rejects(readFile(pointer), { code: 'ENOENT' });
  } finally {
    await service.close();
  }
});

test('resume suggests a linked follow-up only for a terminal task selected by the workspace pointer', async t => {
  const { pointer, report, client, service } = await trackedWorkspace(t);
  try {
    for (const result of ['cancelled', 'failed', 'done']) {
      const id = 'task-' + result;
      const project = result === 'cancelled' ? null : '文档 QA';
      await report('start', '检查文档', '--task', id, '--next', '运行测试', ...(project ? ['--project', project] : []));
      await report('finish', '结束检查', '--result', result, '--evidence', '已复核');
      const brief = JSON.parse(await report('resume', '--json'));
      assert.partialDeepStrictEqual(brief, {
        task_id: id, status: result, ended: true, base_version: 2, follow_up_hint: { parent_task: id, project },
      });
      const command: string = brief.follow_up_hint.command;
      const expected = cliName + ' start "<新目标>"' + (project ? ` --project "${project}"` : '') +
        ` --parent-task "${id}" --actor "<your-agent>" --next "<第一步>"`;
      assert.ok(command.startsWith(expected), command);
      if (!project) assert.doesNotMatch(command, /--project/);
      const markdown = await report('brief');
      const header = markdown.split('## 阶段进展')[0];
      assert.ok(header.includes(command));
      assert.match(header, new RegExp(cliName + ' untrack'));
      assert.equal((await pointer()).task_id, id);
    }
    assert.partialDeepStrictEqual(JSON.parse(await report('resume', 'task-done', '--json')), {
      ended: true, follow_up_hint: null,
    });
    assert.doesNotMatch(await report('brief', 'task-failed'), /sitrepd (?:start|untrack)/);
    assert.equal((await client.list()).length, 3, 'reading a handoff must not start a task');
    const { follow_up_hint: hint } = JSON.parse(await report('resume', '--json'));
    await report('start', '发布文档', '--parent-task', hint.parent_task, '--project', hint.project,
      '--actor', 'claude-code', '--next', '检查上线结果');
    const next = await pointer();
    assert.notEqual(next.task_id, hint.parent_task);
    assert.partialDeepStrictEqual(await client.get(next.task_id), {
      parent_task: 'task-done', project: '文档 QA', actor: 'claude-code', status: 'running',
    });
    assert.equal((await client.get('task-done')).version, 2);
  } finally {
    await service.close();
  }
});

test('start creates a linked task despite a stale session pin and warns before the next report', async t => {
  const { pointer, session, report, client, service } = await trackedWorkspace(t);
  try {
    const old = 'old-ended-task';
    await report('start', '初次检查', '--task', old, '--project', '文档站', '--next', '检查目录');
    await report('finish', '已核对', '--evidence', '10/10');
    const pinned = session(old, client.endpoint);
    const brief = await pinned('resume');
    assert.match(brief, new RegExp(cliName + ' start .*--parent-task "old-ended-task"'));
    assert.doesNotMatch(brief, /请先清除|unset SITREPD_TASK/);
    const output = await pinned('start', '续单任务', '--parent-task', old, '--actor', 'claude-code', '--next', '第一步');
    const { task_id } = JSON.parse(output.split('\n')[0]);
    assert.notEqual(task_id, old);
    assert.equal((await pointer()).task_id, task_id);
    assert.partialDeepStrictEqual(await client.get(task_id), {
      project: '文档站', parent_task: old, actor: 'claude-code', status: 'running',
    });
    assert.ok(output.includes(`SITREPD_TASK=${old} 仍指向旧任务`));
    assert.ok(output.includes(`SITREPD_TASK=${task_id}`) && output.includes(`--task=${task_id}`));
    assert.equal(JSON.parse(await pinned('resume', '--json')).task_id, old);
    await pinned('progress', '继续', '--task', task_id, '--next', '验证');
    assert.equal((await client.get(old)).version, 2);
    const invalid = session('invalid id', client.endpoint);
    const fresh = await invalid('start', '另开', '--no-bind', '--next', '验证');
    assert.notEqual(JSON.parse(fresh.split('\n')[0]).task_id, task_id);
    const named = await pinned('start', '指定任务', '--task', 'named', '--no-bind', '--next', '检查');
    assert.equal(JSON.parse(named.split('\n')[0]).task_id, 'named');
  } finally {
    await service.close();
  }
});

test('handoff, follow-up and untrack commands retain the resolved endpoint and explicit workspace', async t => {
  const { cli, dir, dataDir, report, service, pointer } = await trackedWorkspace(t);
  try {
    const workspace = ['--workspace', dir];
    const location = (command: string) => {
      for (const option of [`--port ${service.port}`, `--data-dir "${dataDir}"`, `--workspace "${dir}"`]) {
        assert.ok(command.includes(option), `${option} missing from ${command}`);
      }
    };
    await report('start', '整理文档', '--task', 'draft', '--next', '核对');
    // Let the binding supply the port and data directory to resume.
    location(await cli('resume', ...workspace));
    await report('finish', '已核对', '--evidence', '4/4');
    const { follow_up_hint } = JSON.parse(await cli('resume', '--json', ...workspace));
    location(follow_up_hint.command);
    const markdown = await cli('resume', ...workspace);
    assert.ok(markdown.includes(follow_up_hint.command));
    location(markdown.split('\n').find(line => line.includes(cliName + ' untrack')) ?? '');
    const otherPort = service.port === 5181 ? 5182 : 5181;
    await assert.rejects(cli('untrack', '--port', String(otherPort), ...workspace), /不匹配/);
    await assert.rejects(cli('untrack', '--data-dir', join(dataDir, 'other'), ...workspace), /不匹配/);
    assert.equal((await pointer()).task_id, 'draft');
    await report('untrack', ...workspace);
    await assert.rejects(pointer(), { code: 'ENOENT' });
  } finally {
    await service.close();
  }
});

test('resume keeps untrusted project names in data and out of the shell template', async t => {
  const { report, service, dataDir } = await trackedWorkspace(t);
  try {
    const project = '报告 "$(example)" `test`\n# 标题';
    await report('start', '整理文档', '--project', project, '--task', 'notes', '--next', '核对');
    await report('finish', '已核对', '--evidence', '4/4');
    const { follow_up_hint: hint } = JSON.parse(await report('brief', '--json'));
    assert.equal(hint.project, project);
    assert.match(hint.command, /--project "<原项目名>" --parent-task "notes"/);
    assert.doesNotMatch(hint.command.replace(dataDir, ''), /example|test|[\r\n]/);
  } finally {
    await service.close();
  }
});

test('VERSION_CONFLICT refreshes a legacy phase even when a branch reported last', async t => {
  const { cli, client, dataDir, service, report } = await trackedWorkspace(t);
  const task_id = 'rebase';
  const attempts: (string | undefined)[] = [];
  const relay = createServer(async (req, res) => {
    const body = req.method === 'POST' ? await text(req) : undefined;
    if (body) {
      const event = JSON.parse(body);
      attempts.push(event.subtopic);
      // Force a real conflict on each initial POST, then let its retry through.
      if (attempts.length === 1 || attempts.length === 3) {
        const start = event.base_version;
        const fields = { v: 1, type: 'progress', task_id, text: 'switch', actor: 'main', next: 'go' };
        await client.report({ ...fields, event_id: 'switch-' + start, base_version: start,
          session: attempts.length === 1 ? 's2' : 's'.repeat(128) });
        await client.report({ ...fields, event_id: 'qa-' + start, base_version: start + 1,
          subagent: 'qa', session: 'branch' });
      }
    }
    const response = await fetch(client.url.slice(0, -1) + req.url, body ? {
      method: 'POST', body, headers: { authorization: req.headers.authorization!, 'content-type': 'application/json' },
    } : {});
    const data = await response.json();
    if (req.url === '/api/health') data.port = port;
    res.writeHead(response.status).end(JSON.stringify(data));
  }).listen(0, '127.0.0.1');
  await once(relay, 'listening');
  const address = relay.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  try {
    await report('start', 'start', '--task', task_id, '--subtopic', 'first', '--next', 'go');
    for (const seq of [4, 7]) {
      const ack = await cli('progress', 'continue', '--next', 'go', '--task', task_id,
        '--port', String(port), '--data-dir', dataDir);
      assert.equal(JSON.parse(ack).seq, seq);
    }
    assert.deepEqual(attempts, ['first', 's2', 's2', undefined]);
    assert.equal((await client.get(task_id)).subtopic, 's'.repeat(128));
  } finally {
    await new Promise<void>(resolve => relay.close(() => resolve()));
    await service.close();
  }
});

test('parallel CLI sub-agents rebase rejected versions without dropping or duplicating events', async t => {
  const { cli, dataDir } = await workspace(t);
  const service = await startService({ port: 0, dataDir });
  const client = new TestClient({ port: service.port, dataDir });
  const id = 'parallel';
  const agents = ['links', 'images', 'search'];
  // Hold the first snapshot responses until every independent process has
  // read version 1. This exercises conflicts even on fast, single-core hosts.
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let reads = 0;
  let conflicts = 0;
  const relay = createServer(async (req, res) => {
    const post = req.method === 'POST';
    const response = await fetch(client.url.slice(0, -1) + req.url, post ? {
      method: 'POST', body: await text(req),
      headers: { authorization: req.headers.authorization!, 'content-type': 'application/json' },
    } : {});
    const data = await response.json();
    if (req.url === '/api/health') data.port = port;
    else if (!post) {
      if (++reads >= agents.length) release();
      await gate;
    } else if (data.error?.code === 'VERSION_CONFLICT') conflicts++;
    res.writeHead(response.status).end(JSON.stringify(data));
  }).listen(0, '127.0.0.1');
  await once(relay, 'listening');
  const address = relay.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  try {
    await cli('start', '验证文档', '--event-id', 'dispatch', '--task', id, '--next', '派发',
      '--data-dir', dataDir, '--port', String(service.port));
    const calls = await Promise.all(agents.map(agent => cli('progress', agent + ' passed',
      '--task', id, '--parent', 'dispatch', '--subagent', agent, '--outcome', 'adopted',
      '--port', String(port), '--data-dir', dataDir, '--next', '汇总')));
    assert.ok(conflicts >= 2);
    assert.deepEqual(calls.map(line => JSON.parse(line).seq).sort(), [2, 3, 4]);
    const { events, version } = await client.get(id);
    assert.equal(version, 4);
    assert.equal(new Set(events.map(event => event.event_id)).size, 4);
    assert.deepEqual(events.slice(1).map(e => 'subagent' in e && e.subagent).sort(), agents.sort());
    assert.deepEqual(events.map(e => e.base_version), [0, 1, 2, 3]);
    assert.equal(JSON.parse(await cli('resume', '--json')).adopted[0].events.length, agents.length);
  } finally {
    release();
    await new Promise<void>(resolve => relay.close(() => resolve()));
    await service.close();
  }
});

test('resume selects an explicit ID, a binding or one active task and otherwise lists choices', async t => {
  const { cli, dir, dataDir, pointer } = await workspace(t);
  const service = await startService({ dataDir, port: 0 });
  try {
    const { port } = service;
    const client = new TestClient({ dataDir, port });
    const endpoint = ['--port', String(port), '--data-dir', dataDir];
    const report = (fields: object) => client.report({
      v: 1, task_id: 'first', type: 'start', text: '发布文档', actor: 'writer',
      event_id: 'start', base_version: 0, next: '检查目录', subtopic: '准备', ...fields,
    });
    assert.deepEqual(JSON.parse(await cli('resume', ...endpoint, '--json')), { tasks: [] });
    await report({});
    await report({ type: 'ask', event_id: 'ask1', base_version: 1, text: '发布时间？' });
    const first = JSON.parse(await cli('brief', '--json', ...endpoint));
    assert.equal(first.pending_ask.event_id, 'ask1');
    assert.equal(first.base_version, 2);
    assert.equal(first.url, client.dashboard('first'));
    const legacySession = 's'.repeat(128);
    await report({ task_id: 'second', session: legacySession, subtopic: undefined });
    const choices = JSON.parse(await cli('resume', '--json', ...endpoint));
    assert.deepEqual(choices.tasks.map((t: { task_id: string }) => t.task_id).sort(), ['first', 'second']);
    assert.match(await cli('resume', ...endpoint), /指定任务/);
    await cli('use', 'first', ...endpoint, '--actor', 'reviewer');
    assert.deepEqual(await pointer(), { task_id: 'first', actor: 'reviewer', port, data_dir: dataDir, subtopic: '准备' });
    assert.match(await cli('resume'), /--ref ask1/);
    assert.equal(JSON.parse(await cli('resume', 'second', '--json', ...endpoint)).task_id, 'second');
    assert.match(await cli('resume', 'second', ...endpoint), /--task=second.*--actor/);
    assert.equal((await pointer()).task_id, 'first', 'a lookup must not rebind the workspace');
    assert.match(await cli('status'), /工作区任务 first · waiting/);
    await cli('use', 'second', '--workspace', dir);
    assert.partialDeepStrictEqual(JSON.parse(await cli('resume', '--json')), {
      task_id: 'second', subtopic: legacySession,
    });
    assert.equal((await pointer()).subtopic, undefined);
    await assert.rejects(cli('use', 'missing'), /未找到此任务/);
    assert.equal((await pointer()).task_id, 'second');
    const rules = await readFile(join(dir, '.git/info/exclude'), 'utf8');
    assert.equal(rules.split(/\r?\n/).filter(s => s === '/.sitrepd/').length, 1);
  } finally {
    await service.close();
  }
});
