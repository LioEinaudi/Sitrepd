import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { ReportEvent } from '../web/types.js';
import { startService, TestClient } from './backend.js';
import { interleaved } from './interleaved.js';

const sample: ReportEvent[] = readFileSync('tests/fixtures/legacy.ndjson', 'utf8').trim().split(/\r?\n/)
  .map(line => JSON.parse(line));
const [start, progress, problem, decision, resolve, ask, answer, done] = sample;
const { task_id } = start;

// Only the binary opens the live database. Faults and old snapshot shapes are
// injected offline, between service runs, in an isolated test directory.
function sandbox(t: TestContext) {
  const dataDir = mkdtempSync(join(tmpdir(), 'sitrepd-store-'));
  const path = join(dataDir, 'sitrepd.sqlite');
  let service: Awaited<ReturnType<typeof startService>> | undefined;
  async function close() {
    await service?.close();
    service = undefined;
  }
  t.after(async () => {
    await close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
  });
  return {
    path,
    close,
    async open() {
      assert.equal(service, undefined);
      service = await startService({ dataDir, port: 0 });
      return new TestClient({ port: service.port, dataDir });
    },
    offline<T>(action: (db: DatabaseSync) => T) {
      assert.equal(service, undefined);
      const db = new DatabaseSync(path);
      try { return action(db); } finally { db.close(); }
    },
  };
}

async function rejects(store: TestClient, event: object, code: string, version?: number, message?: string) {
  const before = await store.list();
  const status = {
    INVALID_EVENT: 400, UNSUPPORTED_VERSION: 400, SUBAGENT_FORBIDDEN: 403,
    TASK_NOT_FOUND: 404, PAYLOAD_TOO_LARGE: 413, INTERNAL_ERROR: 500,
  }[code] ?? 409;
  await assert.rejects(store.report(event), (error: Error & { code?: string; status?: number; version?: number }) =>
    error.code === code && error.status === status && error.version === version &&
    (message === undefined || error.message === message));
  assert.deepEqual(await store.list(), before);
}

async function roundTrip(store: TestClient, events: ReportEvent[]) {
  for (const event of events) await store.report(event);
  const state = await store.get(events[0].task_id);
  assert.deepEqual(state.events.map(({ seq, received_at, ...event }) => event), events);
}

test('strict v1 fields, sizes and query cursors', async t => {
  const store = await sandbox(t).open();
  await rejects(store, { ...start, v: 2 }, 'UNSUPPORTED_VERSION');
  for (const fields of [
    { v: undefined }, { type: 'update' }, { task_id: '..' }, { event_id: 'abc/def' },
    { task_id: 'a'.repeat(129) }, { actor: 'a'.repeat(65) }, { actor: '' },
    { text: '  \t' }, { text: '测'.repeat(1001) }, { next: undefined }, { next: '' },
    { base_version: -1 }, { base_version: 0.5 }, { base_version: 2 ** 53 },
    { evidence: '额外字段' }, { ref: 'e01' }, { result: 'done' }, { seq: 5 }, { received_at: 'now' },
  ]) await rejects(store, { ...start, ...fields }, 'INVALID_EVENT');
  for (const invalid of [
    { ...start, parent_id: 'e01' }, { ...start, session: null }, { ...start, session: 's/1' },
    { ...ask, session: 'x'.repeat(129) }, { ...decision, parent_id: '' }, { ...done, parent_id: '..' },
    { ...resolve, parent_id: 'e03', ref: undefined }, { ...answer, parent_id: 'e06', ref: undefined },
    { ...resolve, ref: undefined }, { ...resolve, evidence: '' }, { ...answer, next: undefined },
    { ...done, result: 'waiting' }, { ...done, evidence: undefined }, { ...done, next: '多余' },
  ]) await rejects(store, invalid, 'INVALID_EVENT');
  const escaped = '\u0001'.repeat(1000);
  await rejects(store, { ...resolve, text: escaped, evidence: escaped, next: escaped }, 'PAYLOAD_TOO_LARGE');
  // The MCP schema test also checks a string cursor, which HTTP encodes as text by design.
  for (const after of [-1, 1.5, 2 ** 53]) {
    await assert.rejects(store.get(task_id, after), { code: 'INVALID_QUERY', status: 400 });
  }
});

test('detail and files are optional on every v1 event, with strict field and total limits', async t => {
  const store = await sandbox(t).open();
  const fields = { detail: 'x'.repeat(4000), files: Array(20).fill('a'.repeat(256)) };
  await roundTrip(store, sample);
  await roundTrip(store, sample.map(event => ({ ...event, ...fields, task_id: 'with-details' })));
  for (const extra of [
    { detail: '  ' }, { detail: 1 }, { detail: fields.detail + 'x' },
    { files: 'a' }, { files: [' '] }, { files: [1] }, { files: [null] },
    { files: ['a'.repeat(257)] }, { files: Array(21).fill('a') }, { file: 'a' },
  ]) await rejects(store, { ...start, ...extra }, 'INVALID_EVENT');
  await rejects(store, { ...start, ...fields, detail: '字'.repeat(4000) }, 'PAYLOAD_TOO_LARGE');
});

test('阶段、子智能体支持中文短标题，结局标记仅限分支事件', async t => {
  const store = await sandbox(t).open();
  const max = '甲'.repeat(64);
  for (const key of ['subtopic', 'subagent']) {
    for (const value of ['', '  \n', max + '乙', 42, null, true]) {
      await rejects(store, { ...progress, [key]: value }, 'INVALID_EVENT');
    }
  }
  for (const invalid of [
    { ...start, subagent: max }, ...[start, ask, answer, done].map(event => ({ ...event, outcome: 'dropped' })),
    ...['', 'Adopted', 'done', 'failed', null, true].map(outcome => ({ ...progress, outcome })),
  ]) await rejects(store, invalid, 'INVALID_EVENT');
  for (const outcome of [undefined, 'adopted', 'dropped'] as const) {
    const id = outcome ?? 'unspecified';
    await roundTrip(store, sample.map(event => ({
      ...event, task_id: id, subtopic: max,
      ...([progress, problem, decision, resolve].includes(event) && { subagent: max, ...(outcome && { outcome }) }),
    })));
    if (outcome) await roundTrip(store, sample.map(event => ({
      ...event, task_id: id + '-plain',
      ...([progress, problem, decision, resolve].includes(event) && { outcome }),
    })));
  }
});

test('branch control fails before field, version and state validation', async t => {
  const store = await sandbox(t).open();
  await store.report(start);
  const before = await store.get(task_id);
  const message = '子 Agent 不能直接结束主任务或变更主任务待答状态，请提交分支进展并由主 Agent 汇总';
  for (const event of [ask, answer, done]) {
    for (const subagent of ['worker', '', null]) {
      await rejects(store, { ...event, subagent }, 'SUBAGENT_FORBIDDEN', undefined, message);
      await rejects(store, { ...event, subagent, seq: 2, received_at: before.updated_at },
        'SUBAGENT_FORBIDDEN', undefined, message);
    }
  }
  // The independent advance() guard is exercised by the Rust protocol tests.
  assert.deepEqual(before, await store.get(task_id));
});

test('项目与父任务只允许在 start 声明，事件重试保持原始归属', async t => {
  const store = await sandbox(t).open();
  const project = '文'.repeat(64);
  const parent_task = 'release:2026';
  const child = { ...start, project, parent_task };
  for (const fields of [
    { project: '' }, { project: ' \t' }, { project: project + '档' }, { project: null },
    { parent_task: '../root' }, { parent_task: '' }, { parent_task: 'a'.repeat(129) },
  ]) await rejects(store, { ...start, ...fields }, 'INVALID_EVENT');
  for (const event of sample.slice(1)) {
    await rejects(store, { ...event, project }, 'INVALID_EVENT');
    await rejects(store, { ...event, parent_task }, 'INVALID_EVENT');
  }
  await rejects(store, child, 'INVALID_PARENT_TASK');
  await rejects(store, { ...child, parent_task: task_id }, 'INVALID_PARENT_TASK');
  await store.report({ ...start, project, task_id: parent_task });
  await rejects(store, { ...child, project: 'other' }, 'INVALID_PARENT_TASK');
  await store.report(child);
  await store.report(progress);
  assert.partialDeepStrictEqual(await store.get(task_id, 2), { project, parent_task, version: 2, events: [] });
  assert.equal((await store.report(Object.fromEntries(Object.entries(child).reverse()))).duplicate, true);
  await rejects(store, { ...child, project: 'other' }, 'EVENT_ID_CONFLICT', 2);
  await rejects(store, { ...child, parent_task: 'other' }, 'EVENT_ID_CONFLICT', 2);
  // Both links across a standalone task boundary are legal. A parent alone
  // does not silently change the project submitted by a client.
  await store.report({ ...start, task_id: 'standalone', parent_task });
  assert.equal((await store.get('standalone')).project, undefined);
  await store.report({ ...start, project, task_id: 'follow-up', parent_task: 'standalone' });
  assert.equal((await store.get('follow-up')).project, project);
});

test('未升级的 v1 快照按需补齐主干阶段与问题计数，读取不改库，续报后保持准确', async t => {
  const dir = sandbox(t);
  const original = await dir.open();
  for (const event of interleaved.slice(0, 19)) await original.report(event);
  const id = interleaved[0].task_id;
  const before = await original.get(id);
  assert.equal(before.stage_count, 7);
  assert.deepEqual(before.problem_counts, { open: 1, closed: 1 });
  await dir.close();

  const snapshot = (db: DatabaseSync) => db.prepare('SELECT snapshot FROM tasks').get()!.snapshot;
  const schema = (db: DatabaseSync) => db.prepare('SELECT sql FROM sqlite_schema ORDER BY name').all();
  dir.offline(db => db.exec("UPDATE tasks SET snapshot = json_remove(snapshot, '$.stage_count', '$.last_stage', '$.problem_counts')"));
  const old = dir.offline(snapshot);
  const tables = dir.offline(schema);
  const restored = await dir.open();
  assert.deepEqual(await restored.get(id), before);
  assert.equal((await restored.list())[0].stage_count, 7);
  assert.equal((await restored.report(interleaved[0])).duplicate, true);
  await dir.close();
  assert.equal(dir.offline(snapshot), old);
  const writer = await dir.open();
  for (const event of interleaved.slice(19)) await writer.report(event);
  const full = await writer.get(id, 25);
  assert.equal(full.stage_count, 8);
  assert.deepEqual(full.problem_counts, { open: 0, closed: 2 });
  assert.equal('last_stage' in full, false);
  await dir.close();
  assert.deepEqual(dir.offline(schema), tables);
  assert.equal(dir.offline(db => db.prepare('PRAGMA user_version').get()!.user_version), 1);
});

test('旧快照带分支尾节点时从主干恢复阶段、汇报者和下一步，保留分支且不改写历史', async t => {
  const dir = sandbox(t);
  const original = await dir.open();
  await original.report({ ...start, subtopic: '准备' });
  await original.report({ ...progress, actor: 'claude-code', session: 'legacy-phase', next: '主干计划' });
  await original.report({ ...problem, actor: 'worker', subagent: '校验', subtopic: '准备', next: '分支计划' });
  const history = (await original.get(task_id)).events;
  await dir.close();

  // Recreate the last-event-wins shape written by the previous daemon.
  dir.offline(db => db.prepare(`UPDATE tasks SET snapshot = json_set(
    json_remove(snapshot, '$.subtopic', '$.subagent_states'), '$.actor', ?, '$.next', ?)`)
    .run(history[2].actor, '分支计划'));
  const snapshot = (db: DatabaseSync) => db.prepare('SELECT snapshot FROM tasks').get()!.snapshot;
  const old = dir.offline(snapshot);
  const restored = await dir.open();
  const before = await restored.get(task_id, 3);
  assert.partialDeepStrictEqual(before, {
    actor: 'claude-code', subtopic: 'legacy-phase', next: '主干计划', events: [],
    subagent_states: { 校验: { actor: 'worker', seq: 3, updated_at: history[2].received_at } },
  });
  before.subagent_states!.校验.actor = 'untrusted';
  assert.equal((await restored.get(task_id, 3)).subagent_states!.校验.actor, 'worker');
  await dir.close();
  assert.equal(dir.offline(snapshot), old);
  const writer = await dir.open();
  await writer.report(decision);
  const after = await writer.get(task_id);
  assert.equal(after.subtopic, 'legacy-phase');
  assert.equal(after.subagent_states!.校验.actor, 'worker');
  assert.deepEqual(after.events.slice(0, 3), history);
  await dir.close();
  assert.equal(dir.offline(db => db.prepare('PRAGMA user_version').get()!.user_version), 1);
});

test('无 parent_id 的子代理不增加阶段计数，也不改变下一条主干的分段依据', async t => {
  const store = await sandbox(t).open();
  await store.report({ ...start, subtopic: '阶段A' });
  await store.report({ ...progress, subagent: '链接', subtopic: '阶段B' });
  assert.equal((await store.list())[0].stage_count, 1);
  await store.report({ ...problem, subtopic: '阶段A' });
  assert.equal((await store.get(task_id)).stage_count, 1);
  await store.report({ ...decision, subtopic: '阶段B' });
  assert.equal((await store.get(task_id)).stage_count, 2);
});

test('主干阶段和计划跨分支保留，问题、版本和最新分支结果分别更新', async t => {
  const store = await sandbox(t).open();
  await store.report({ ...start, subtopic: '准备' });
  await store.report({ ...progress, actor: 'claude-code', subtopic: '检查', next: '主干汇总' });
  await store.report({ ...problem, actor: 'worker', subagent: '链接', next: '修复链接', subtopic: '准备' });
  await store.report({ ...decision, actor: 'worker2', subagent: '目录', next: '生成目录' });
  const state = await store.get(task_id, 4);
  assert.partialDeepStrictEqual(state, {
    subtopic: '检查', actor: 'claude-code', next: '主干汇总', version: 4, events: [],
    subagent_states: {
      链接: { seq: 3, next: '修复链接', actor: 'worker' },
      目录: { seq: 4, event_id: decision.event_id, actor: 'worker2', next: '生成目录', text: decision.text,
        updated_at: state.updated_at },
    },
    last_event: { seq: 4, actor: 'worker2', received_at: state.updated_at },
  });
  assert.deepEqual(state.open_problems.map(event => event.event_id), [problem.event_id]);
  await rejects(store, { ...done, base_version: 4 }, 'OPEN_PROBLEMS');
  await store.report({ ...resolve, actor: 'worker', subagent: '链接', outcome: 'adopted' });
  const fixed = await store.get(task_id);
  assert.deepEqual(fixed.open_problems, []);
  assert.equal(fixed.subagent_states!.链接.outcome, 'adopted');
  assert.equal(fixed.subagent_states!.链接.seq, 5);
  assert.deepEqual(fixed.subagent_states!.目录, state.subagent_states!.目录);
  await store.report({ ...done, base_version: 5 });
  assert.partialDeepStrictEqual(await store.get(task_id), {
    subtopic: '检查', actor: done.actor, next: null, status: 'done', subagent_states: fixed.subagent_states,
  });
});

test('分支舍弃或采纳不会关闭问题，也不会结束任务', async t => {
  const store = await sandbox(t).open();
  await store.report(start);
  await store.report(progress);
  await store.report(problem);
  const attempt = { ...decision, parent_id: problem.event_id, subtopic: '目录校验', subagent: '目录', outcome: 'dropped' };
  await store.report(attempt);
  const other = { ...attempt, event_id: 'new', base_version: 4, outcome: 'adopted' };
  await store.report(other);
  assert.deepEqual((await store.get(task_id)).open_problems.map(event => event.event_id), [problem.event_id]);
  assert.equal((await store.get(task_id)).status, 'running');
  await rejects(store, { ...done, base_version: 5 }, 'OPEN_PROBLEMS');
  await store.report({ ...resolve, base_version: 5, parent_id: other.event_id });
  assert.deepEqual((await store.get(task_id)).open_problems, []);
  assert.equal('outcome' in (await store.get(task_id)).last_event, false);
  const reordered = Object.fromEntries(Object.entries(attempt).reverse());
  assert.deepEqual(await store.report(reordered), { task_id, event_id: 'e04', seq: 4, version: 6, duplicate: true });
  for (const change of [{ outcome: 'adopted' }, { subagent: '标题' }, { subtopic: '正文' }]) {
    await rejects(store, { ...attempt, ...change }, 'EVENT_ID_CONFLICT', 6);
  }
});

test('optional session and parent_id survive all phases without changing ref semantics', async t => {
  const store = await sandbox(t).open();
  const events = sample.map((event, i) => ({
    ...event,
    session: i < 6 ? 's1' : 's2',
    ...(i > 0 && { parent_id: sample[i - 1].event_id }),
  }));
  for (const [i, event] of events.entries()) {
    assert.equal((await store.report(event)).seq, i + 1);
    const state = await store.get(task_id);
    assert.equal(state.pending_ask?.event_id, i === 5 ? ask.event_id : undefined);
    assert.deepEqual(state.open_problems.map(p => p.event_id), i === 2 || i === 3 ? [problem.event_id] : []);
  }
  const history = await store.get(task_id);
  assert.equal(history.status, 'done');
  assert.deepEqual(history.events.map(({ seq, received_at, ...event }) => event), events);
  assert.deepEqual(await store.report(events[3]), { task_id, event_id: 'e04', seq: 4, version: 8, duplicate: true });
  await rejects(store, { ...events[3], session: 's2' }, 'EVENT_ID_CONFLICT', 8);
  await rejects(store, { ...events[3], parent_id: 'missing' }, 'EVENT_ID_CONFLICT', 8);
  assert.deepEqual(await store.get(task_id), history);
});

test('check task-scoped parent after version and before append, never create gaps', async t => {
  const store = await sandbox(t).open();
  await rejects(store, { ...start, parent_id: 'e01' }, 'INVALID_EVENT');
  await store.report(start);
  await store.report({ ...start, task_id: 'other', event_id: 'remote' });
  await rejects(store, { ...progress, base_version: 0, parent_id: 'remote' }, 'VERSION_CONFLICT', 1);
  for (const parent_id of ['remote', 'missing', progress.event_id]) {
    await rejects(store, { ...progress, parent_id }, 'INVALID_PARENT_ID');
  }
  assert.equal((await store.get(task_id)).events.length, 1);
  assert.equal((await store.report({ ...progress, parent_id: start.event_id })).seq, 2);
});

test('duplicate before version/state, key order independent, sequence and receipt unchanged', async t => {
  const dir = sandbox(t);
  const store = await dir.open();
  for (const event of sample.slice(0, 5)) await store.report(event);
  const original = await store.get(task_id);
  assert.equal(original.started_at, original.events[0].received_at);
  const reordered = Object.fromEntries(Object.entries(problem).reverse()) as ReportEvent;
  assert.deepEqual(await store.report(reordered), { task_id, event_id: 'e03', seq: 3, version: 5, duplicate: true });
  await rejects(store, { ...problem, text: '改动' }, 'EVENT_ID_CONFLICT', 5);
  await rejects(store, { ...ask, base_version: 4 }, 'VERSION_CONFLICT', 5);
  assert.deepEqual(await store.get(task_id), original);

  for (const event of [ask, answer, done]) await store.report(event);
  assert.deepEqual(await store.report(done), { task_id, event_id: 'e08', seq: 8, version: 8, duplicate: true });
  await rejects(store, { ...progress, event_id: 'new', base_version: 8 }, 'TASK_ENDED');
  const state = await store.get(task_id, 5);
  assert.equal(state.started_at, original.started_at);
  assert.equal(state.updated_at, state.events.at(-1)?.received_at);
  assert.deepEqual(state.events.map((event) => event.seq), [6, 7, 8]);
  assert.equal(state.status, 'done');
  assert.equal(state.next, null);
  assert.equal(state.pending_ask, null);
  assert.deepEqual(state.open_problems, []);
  assert.deepEqual((await store.get(task_id, 8)).events, []);
  for (const event of state.events) assert.equal(new Date(event.received_at).toISOString(), event.received_at);
  await dir.close();
  // Check the actual committed bytes against the original v1 schema order.
  const order = ['v', 'task_id', 'event_id', 'actor', 'base_version', 'text', 'next', 'type', 'ref', 'result', 'evidence'];
  const rows = dir.offline(db => db.prepare('SELECT payload FROM events ORDER BY seq').all());
  assert.deepEqual(rows.map(row => row.payload), sample.map(event => JSON.stringify(event, order)));
});

test('task-scoped references, two interleaved problems and no premature success', async t => {
  const store = await sandbox(t).open();
  await rejects(store, { ...progress, base_version: 0 }, 'TASK_NOT_FOUND');
  await store.report(start);
  await rejects(store, { ...start, event_id: 'other', base_version: 1 }, 'TASK_EXISTS');
  await store.report({ ...start, task_id: 'other' });
  await store.report({ ...problem, task_id: 'other', base_version: 1, event_id: 'remote' });
  await store.report(progress);
  await store.report(problem);
  await store.report({ ...problem, event_id: 'second', base_version: 3 });
  await rejects(store, { ...resolve, ref: 'remote' }, 'INVALID_REF');
  await rejects(store, { ...resolve, ref: 'e02' }, 'INVALID_REF');
  await store.report(resolve);
  assert.deepEqual((await store.get(task_id)).open_problems.map((event) => event.event_id), ['second']);
  await rejects(store, { ...resolve, event_id: 'repeat', base_version: 5 }, 'INVALID_REF');
  await rejects(store, { ...done, base_version: 5 }, 'OPEN_PROBLEMS');
  await store.report({ ...resolve, ref: 'second', event_id: 'repair', base_version: 5 });
  await store.report({ ...done, base_version: 6 });
  assert.equal((await store.get(task_id)).status, 'done');
  assert.equal((await store.get('other')).open_problems.length, 1);
});

for (const result of ['failed', 'cancelled'] as const) {
  test(`matching ask only, second ask, ${result} while waiting retains history`, async t => {
    const store = await sandbox(t).open();
    for (const event of sample.slice(0, 4)) await store.report(event);
    await rejects(store, { ...answer, base_version: 4 }, 'INVALID_REF');
    await store.report({ ...ask, base_version: 4 });
    await rejects(store, { ...decision, event_id: 'new', base_version: 5 }, 'WAITING_FOR_ANSWER');
    await rejects(store, { ...done, base_version: 5 }, 'WAITING_FOR_ANSWER');
    await store.report({ ...answer, base_version: 5 });
    assert.equal((await store.get(task_id)).status, 'running');
    await store.report({ ...ask, event_id: 'again', base_version: 6 });
    await rejects(store, { ...answer, event_id: 'late', base_version: 7 }, 'INVALID_REF');
    assert.equal((await store.get(task_id)).pending_ask?.event_id, 'again');
    await store.report({ ...done, result, evidence: undefined });
    const state = await store.get(task_id);
    assert.equal(state.status, result);
    assert.equal(state.pending_ask, null);
    assert.equal(state.next, null);
    assert.equal(state.open_problems.length, 1);
    assert.equal(state.events.length, 8);
    await rejects(store, { ...progress, event_id: 'new', base_version: 8 }, 'TASK_ENDED');
  });
}

test('snapshot failure after event insert rolls back without a sequence gap', async t => {
  const dir = sandbox(t);
  const original = await dir.open();
  await original.report(start);
  await dir.close();
  dir.offline(db => db.exec("CREATE TRIGGER inject BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT, 'injected'); END"));
  const failing = await dir.open();
  await rejects(failing, progress, 'INTERNAL_ERROR');
  assert.equal((await failing.get(task_id)).events.length, 1);
  await dir.close();

  // A running server owns an exclusive SQLite lock. The native Store test
  // wal_exclusivity_rollback_and_schema_guard also exercises STORE_BUSY.
  dir.offline(db => {
    assert.equal(db.prepare('SELECT count(*) AS n FROM events').get()!.n, 1);
    db.exec('DROP TRIGGER inject');
  });
  const recovered = await dir.open();
  assert.deepEqual(await recovered.report(progress), { task_id, event_id: 'e02', seq: 2, version: 2, duplicate: false });
  assert.equal((await recovered.get(task_id)).version, 2);
});

test('cold backup after e05, restore and guard against unknown database versions', async t => {
  const source = sandbox(t);
  const backup = sandbox(t);
  const original = await source.open();
  for (const event of sample.slice(0, 5)) await original.report(event);
  const expected = await original.get(task_id);
  await source.close();
  copyFileSync(source.path, backup.path);
  const restored = await backup.open();
  assert.deepEqual(await restored.get(task_id), expected);
  assert.equal((await restored.report(ask)).seq, 6);
  await backup.close();

  source.offline(db => {
    assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 1);
    db.exec('PRAGMA user_version = 2');
  });
  await assert.rejects(source.open(), /数据库版本/);
  assert.equal(source.offline(db => db.prepare('PRAGMA user_version').get()!.user_version), 2);
});
