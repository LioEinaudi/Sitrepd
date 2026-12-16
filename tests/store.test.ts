import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { advance, AppError, eventSchema, getTaskSchema, parseEvent, type ReportEvent } from '../src/protocol.js';
import { Store } from '../src/store.js';
import { interleaved } from './interleaved.js';

const sample = readFileSync('tests/fixtures/legacy.ndjson', 'utf8').trim().split(/\r?\n/)
  .map((line) => parseEvent(JSON.parse(line)));
const [start, progress, problem, decision, resolve, ask, answer, done] = sample;
const { task_id } = start;

function setup(t: TestContext, path = ':memory:') {
  const store = new Store(path);
  t.after(() => store.close());
  return store;
}

function rejects(store: Store, event: unknown, code: string, version?: number) {
  const before = store.list();
  assert.throws(() => store.report(event),
    (error) => error instanceof AppError && error.code === code && error.version === version);
  assert.deepEqual(store.list(), before);
}

test('strict v1 fields, sizes and query cursors', () => {
  assert.throws(() => parseEvent({ ...start, v: 2 }), { code: 'UNSUPPORTED_VERSION' });
  for (const fields of [
    { v: undefined }, { type: 'update' }, { task_id: '..' }, { event_id: 'abc/def' },
    { task_id: 'a'.repeat(129) }, { actor: 'a'.repeat(65) }, { actor: '' },
    { text: '  \t' }, { text: '测'.repeat(1001) }, { next: undefined }, { next: '' },
    { base_version: -1 }, { base_version: 0.5 }, { base_version: 2 ** 53 },
    { evidence: '额外字段' }, { ref: 'e01' }, { result: 'done' }, { seq: 5 }, { received_at: 'now' },
  ]) {
    assert.throws(() => parseEvent({ ...start, ...fields }), { code: 'INVALID_EVENT' });
  }
  for (const invalid of [
    { ...start, parent_id: 'e01' }, { ...start, session: null }, { ...start, session: 's/1' },
    { ...ask, session: 'x'.repeat(129) }, { ...decision, parent_id: '' }, { ...done, parent_id: '..' },
    { ...resolve, parent_id: 'e03', ref: undefined }, { ...answer, parent_id: 'e06', ref: undefined },
    { ...resolve, ref: undefined }, { ...resolve, evidence: '' }, { ...answer, next: undefined },
    { ...done, result: 'waiting' }, { ...done, evidence: undefined }, { ...done, next: '多余' },
  ]) {
    assert.throws(() => parseEvent(invalid), { code: 'INVALID_EVENT' });
  }
  const escaped = '\u0001'.repeat(1000);
  assert.throws(() => parseEvent({ ...resolve, text: escaped, evidence: escaped, next: escaped }),
    { code: 'PAYLOAD_TOO_LARGE' });
  for (const after_seq of [-1, 1.5, '1', 2 ** 53]) {
    assert.equal(getTaskSchema.safeParse({ task_id, after_seq }).success, false);
  }
});

test('detail and files are optional on every v1 event, with strict field and total limits', () => {
  const fields = { detail: 'x'.repeat(4000), files: Array(20).fill('a'.repeat(256)) };
  for (const event of sample) {
    const input = { ...event, ...fields };
    assert.deepEqual(parseEvent(input), input);
    assert.deepEqual(parseEvent(event), event);
  }
  for (const extra of [
    { detail: '  ' }, { detail: 1 }, { detail: fields.detail + 'x' },
    { files: 'a' }, { files: [' '] }, { files: [1] }, { files: [null] },
    { files: ['a'.repeat(257)] }, { files: Array(21).fill('a') }, { file: 'a' },
  ]) assert.throws(() => parseEvent({ ...start, ...extra }), { code: 'INVALID_EVENT' });
  assert.throws(() => parseEvent({ ...start, ...fields, detail: '字'.repeat(4000) }), { code: 'PAYLOAD_TOO_LARGE' });
});

test('阶段、子智能体支持中文短标题，结局标记仅限分支事件', () => {
  const max = '甲'.repeat(64);
  for (const key of ['subtopic', 'subagent']) {
    for (const value of ['', '  \n', max + '乙', 42, null, true]) {
      assert.throws(() => parseEvent({ ...progress, [key]: value }), { code: 'INVALID_EVENT' });
    }
  }
  for (const invalid of [
    { ...start, subagent: max }, ...[start, ask, answer, done].map(event => ({ ...event, outcome: 'dropped' })),
    ...['', 'Adopted', 'done', 'failed', null, true].map(outcome => ({ ...progress, outcome })),
  ]) assert.throws(() => parseEvent(invalid), { code: 'INVALID_EVENT' });
  for (const event of sample) {
    const branch = [progress, problem, decision, resolve].includes(event);
    const input = { ...event, subtopic: max, ...(branch && { subagent: max }) };
    assert.deepEqual(parseEvent(input), input);
  }
  for (const event of [progress, problem, decision, resolve]) {
    for (const outcome of ['adopted', 'dropped']) {
      assert.deepEqual(parseEvent({ ...event, outcome }), { ...event, outcome });
    }
  }
});

test('parseEvent and advance independently reject branch control events before other validation', t => {
  const store = setup(t);
  store.report(start);
  const before = store.get(task_id);
  const forbidden = {
    status: 403, code: 'SUBAGENT_FORBIDDEN',
    message: '子 Agent 不能直接结束主任务或变更主任务待答状态，请提交分支进展并由主 Agent 汇总',
  };
  for (const event of [ask, answer, done]) {
    assert.equal(eventSchema.safeParse({ ...event, subagent: 'worker' }).success, false);
    for (const subagent of ['worker', '', null]) {
      assert.throws(() => parseEvent({ ...event, subagent }), forbidden);
      const stored = { ...event, seq: 2, received_at: before.updated_at };
      Object.assign(stored, { subagent });
      assert.throws(() => advance(before, stored), forbidden);
    }
  }
  assert.deepEqual(before, store.get(task_id));
});

test('项目与父任务只允许在 start 声明，事件重试保持原始归属', t => {
  const store = setup(t);
  const project = '文'.repeat(64);
  const parent_task = 'release:2026';
  const child = { ...start, project, parent_task };
  for (const fields of [
    { project: '' }, { project: ' \t' }, { project: project + '档' }, { project: null },
    { parent_task: '../root' }, { parent_task: '' }, { parent_task: 'a'.repeat(129) },
  ]) rejects(store, { ...start, ...fields }, 'INVALID_EVENT');
  for (const event of sample.slice(1)) {
    rejects(store, { ...event, project }, 'INVALID_EVENT');
    rejects(store, { ...event, parent_task }, 'INVALID_EVENT');
  }
  rejects(store, child, 'INVALID_PARENT_TASK');
  rejects(store, { ...child, parent_task: task_id }, 'INVALID_PARENT_TASK');
  store.report({ ...start, project, task_id: parent_task });
  rejects(store, { ...child, project: 'other' }, 'INVALID_PARENT_TASK');
  store.report(child);
  store.report(progress);
  assert.partialDeepStrictEqual(store.get(task_id, 2), { project, parent_task, version: 2, events: [] });
  assert.equal(store.report(Object.fromEntries(Object.entries(child).reverse())).duplicate, true);
  rejects(store, { ...child, project: 'other' }, 'EVENT_ID_CONFLICT', 2);
  rejects(store, { ...child, parent_task: 'other' }, 'EVENT_ID_CONFLICT', 2);
  // Both links across a standalone task boundary are legal. A parent alone
  // does not silently change the project submitted by a client.
  store.report({ ...start, task_id: 'standalone', parent_task });
  assert.equal(store.get('standalone').project, undefined);
  store.report({ ...start, project, task_id: 'follow-up', parent_task: 'standalone' });
  assert.equal(store.get('follow-up').project, project);
});

test('未升级的 v1 快照按需补齐主干阶段与问题计数，读取不改库，续报后保持准确', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sitrepd-legacy-'));
  const path = join(dir, 'old.sqlite');
  const original = new Store(path);
  for (const event of interleaved.slice(0, 19)) original.report(event);
  const id = interleaved[0].task_id;
  const before = original.get(id);
  assert.equal(before.stage_count, 7);
  assert.deepEqual(before.problem_counts, { open: 1, closed: 1 });
  original.close();

  const db = new DatabaseSync(path);
  db.exec("UPDATE tasks SET snapshot = json_remove(snapshot, '$.stage_count', '$.last_stage', '$.problem_counts')");
  const snapshot = () => db.prepare('SELECT snapshot FROM tasks').get()!.snapshot;
  const schema = () => db.prepare("SELECT sql FROM sqlite_schema ORDER BY name").all();
  const old = snapshot();
  const tables = schema();
  const restored = setup(t, path);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.deepEqual(restored.get(id), before);
  assert.equal(restored.list()[0].stage_count, 7);
  assert.equal(restored.report(interleaved[0]).duplicate, true);
  assert.equal(snapshot(), old);
  for (const event of interleaved.slice(19)) restored.report(event);
  const full = restored.get(id, 25);
  assert.equal(full.stage_count, 8);
  assert.deepEqual(full.problem_counts, { open: 0, closed: 2 });
  assert.equal('last_stage' in full, false);
  assert.deepEqual(schema(), tables);
  assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 1);
});

test('旧快照带分支尾节点时从主干恢复阶段、汇报者和下一步，保留分支且不改写历史', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sitrepd-legacy-branch-'));
  const path = join(dir, 'old.sqlite');
  const original = new Store(path);
  original.report({ ...start, subtopic: '准备' });
  original.report({ ...progress, actor: 'claude-code', session: 'legacy-phase', next: '主干计划' });
  original.report({ ...problem, actor: 'worker', subagent: '校验', subtopic: '准备', next: '分支计划' });
  const history = original.get(task_id).events;
  original.close();

  // Recreate the last-event-wins shape written by the previous daemon.
  const db = new DatabaseSync(path);
  db.prepare(`UPDATE tasks SET snapshot = json_set(
    json_remove(snapshot, '$.subtopic', '$.subagent_states'), '$.actor', ?, '$.next', ?)`)
    .run(history[2].actor, '分支计划');
  const snapshot = () => db.prepare('SELECT snapshot FROM tasks').get()!.snapshot;
  const old = snapshot();
  const restored = setup(t, path);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const before = restored.get(task_id, 3);
  assert.partialDeepStrictEqual(before, {
    actor: 'claude-code', subtopic: 'legacy-phase', next: '主干计划', events: [],
    subagent_states: { 校验: { actor: 'worker', seq: 3, updated_at: history[2].received_at } },
  });
  before.subagent_states!.校验.actor = 'untrusted';
  assert.equal(restored.list()[0].subagent_states!.校验.actor, 'worker');
  assert.equal(snapshot(), old);
  restored.report(decision);
  const after = restored.get(task_id);
  assert.equal(after.subtopic, 'legacy-phase');
  assert.equal(after.subagent_states!.校验.actor, 'worker');
  assert.deepEqual(after.events.slice(0, 3), history);
  assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 1);
});

test('无 parent_id 的子代理不增加阶段计数，也不改变下一条主干的分段依据', t => {
  const store = setup(t);
  store.report({ ...start, subtopic: '阶段A' });
  store.report({ ...progress, subagent: '链接', subtopic: '阶段B' });
  assert.equal(store.list()[0].stage_count, 1);
  store.report({ ...problem, subtopic: '阶段A' });
  assert.equal(store.get(task_id).stage_count, 1);
  store.report({ ...decision, subtopic: '阶段B' });
  assert.equal(store.get(task_id).stage_count, 2);
});

test('主干阶段和计划跨分支保留，问题、版本和最新分支结果分别更新', t => {
  const store = setup(t);
  store.report({ ...start, subtopic: '准备' });
  store.report({ ...progress, actor: 'claude-code', subtopic: '检查', next: '主干汇总' });
  store.report({ ...problem, actor: 'worker', subagent: '链接', next: '修复链接', subtopic: '准备' });
  store.report({ ...decision, actor: 'worker2', subagent: '目录', next: '生成目录' });
  const state = store.get(task_id, 4);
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
  rejects(store, { ...done, base_version: 4 }, 'OPEN_PROBLEMS');
  store.report({ ...resolve, actor: 'worker', subagent: '链接', outcome: 'adopted' });
  const fixed = store.get(task_id);
  assert.deepEqual(fixed.open_problems, []);
  assert.equal(fixed.subagent_states!.链接.outcome, 'adopted');
  assert.equal(fixed.subagent_states!.链接.seq, 5);
  assert.deepEqual(fixed.subagent_states!.目录, state.subagent_states!.目录);
  store.report({ ...done, base_version: 5 });
  assert.partialDeepStrictEqual(store.get(task_id), {
    subtopic: '检查', actor: done.actor, next: null, status: 'done', subagent_states: fixed.subagent_states,
  });
});

test('分支舍弃或采纳不会关闭问题，也不会结束任务', t => {
  const store = setup(t);
  store.report(start);
  store.report(progress);
  store.report(problem);
  const attempt = { ...decision, parent_id: problem.event_id, subtopic: '目录校验', subagent: '目录', outcome: 'dropped' };
  store.report(attempt);
  const other = { ...attempt, event_id: 'new', base_version: 4, outcome: 'adopted' };
  store.report(other);
  assert.deepEqual(store.get(task_id).open_problems.map(event => event.event_id), [problem.event_id]);
  assert.equal(store.get(task_id).status, 'running');
  rejects(store, { ...done, base_version: 5 }, 'OPEN_PROBLEMS');
  store.report({ ...resolve, base_version: 5, parent_id: other.event_id });
  assert.deepEqual(store.get(task_id).open_problems, []);
  assert.equal('outcome' in store.get(task_id).last_event, false);
  const reordered = Object.fromEntries(Object.entries(attempt).reverse());
  assert.deepEqual(store.report(reordered), { task_id, event_id: 'e04', seq: 4, version: 6, duplicate: true });
  for (const change of [{ outcome: 'adopted' }, { subagent: '标题' }, { subtopic: '正文' }]) {
    rejects(store, { ...attempt, ...change }, 'EVENT_ID_CONFLICT', 6);
  }
});

test('optional session and parent_id survive all phases without changing ref semantics', t => {
  const store = setup(t);
  const events = sample.map((event, i) => ({
    ...event,
    session: i < 6 ? 's1' : 's2',
    ...(i > 0 && { parent_id: sample[i - 1].event_id }),
  }));
  for (const [i, event] of events.entries()) {
    assert.equal(store.report(event).seq, i + 1);
    const state = store.get(task_id);
    assert.equal(state.pending_ask?.event_id, i === 5 ? ask.event_id : undefined);
    assert.deepEqual(state.open_problems.map(p => p.event_id), i === 2 || i === 3 ? [problem.event_id] : []);
  }
  const history = store.get(task_id);
  assert.equal(history.status, 'done');
  assert.deepEqual(history.events.map(({ seq, received_at, ...event }) => event), events);
  assert.deepEqual(store.report(events[3]), { task_id, event_id: 'e04', seq: 4, version: 8, duplicate: true });
  rejects(store, { ...events[3], session: 's2' }, 'EVENT_ID_CONFLICT', 8);
  rejects(store, { ...events[3], parent_id: 'missing' }, 'EVENT_ID_CONFLICT', 8);
  assert.deepEqual(store.get(task_id), history);
});

test('check task-scoped parent after version and before append, never create gaps', t => {
  const store = setup(t);
  rejects(store, { ...start, parent_id: 'e01' }, 'INVALID_EVENT');
  store.report(start);
  store.report({ ...start, task_id: 'other', event_id: 'remote' });
  rejects(store, { ...progress, base_version: 0, parent_id: 'remote' }, 'VERSION_CONFLICT', 1);
  for (const parent_id of ['remote', 'missing', progress.event_id]) {
    rejects(store, { ...progress, parent_id }, 'INVALID_PARENT_ID');
  }
  assert.equal(store.get(task_id).events.length, 1);
  assert.equal(store.report({ ...progress, parent_id: start.event_id }).seq, 2);
});

test('duplicate before version/state, key order independent, sequence and receipt unchanged', (t) => {
  const store = setup(t);
  // Store.report compares canonical JSON bytes, including key order, with older v1 databases.
  for (const event of sample) {
    const order = ['v', 'task_id', 'event_id', 'actor', 'base_version', 'text', 'next', 'type', 'ref', 'result', 'evidence'];
    assert.equal(JSON.stringify(event), JSON.stringify(event, order));
  }
  for (const event of sample.slice(0, 5)) store.report(event);
  const original = store.get(task_id);
  assert.equal(original.started_at, original.events[0].received_at);
  const reordered = Object.fromEntries(Object.entries(problem).reverse()) as ReportEvent;
  assert.deepEqual(store.report(reordered), { task_id, event_id: 'e03', seq: 3, version: 5, duplicate: true });
  rejects(store, { ...problem, text: '改动' }, 'EVENT_ID_CONFLICT', 5);
  rejects(store, { ...ask, base_version: 4 }, 'VERSION_CONFLICT', 5);
  assert.deepEqual(store.get(task_id), original);

  for (const event of [ask, answer, done]) store.report(event);
  assert.deepEqual(store.report(done), { task_id, event_id: 'e08', seq: 8, version: 8, duplicate: true });
  rejects(store, { ...progress, event_id: 'new', base_version: 8 }, 'TASK_ENDED');
  const state = store.get(task_id, 5);
  assert.equal(state.started_at, original.started_at);
  assert.equal(state.updated_at, state.events.at(-1)?.received_at);
  assert.deepEqual(state.events.map((event) => event.seq), [6, 7, 8]);
  assert.equal(state.status, 'done');
  assert.equal(state.next, null);
  assert.equal(state.pending_ask, null);
  assert.deepEqual(state.open_problems, []);
  assert.deepEqual(store.get(task_id, 8).events, []);
  for (const event of state.events) assert.equal(new Date(event.received_at).toISOString(), event.received_at);
});

test('task-scoped references, two interleaved problems and no premature success', (t) => {
  const store = setup(t);
  rejects(store, { ...progress, base_version: 0 }, 'TASK_NOT_FOUND');
  store.report(start);
  rejects(store, { ...start, event_id: 'other', base_version: 1 }, 'TASK_EXISTS');
  store.report({ ...start, task_id: 'other' });
  store.report({ ...problem, task_id: 'other', base_version: 1, event_id: 'remote' });
  store.report(progress);
  store.report(problem);
  store.report({ ...problem, event_id: 'second', base_version: 3 });
  rejects(store, parseEvent({ ...resolve, ref: 'remote' }), 'INVALID_REF');
  rejects(store, parseEvent({ ...resolve, ref: 'e02' }), 'INVALID_REF');
  store.report(resolve);
  assert.deepEqual(store.get(task_id).open_problems.map((event) => event.event_id), ['second']);
  rejects(store, { ...resolve, event_id: 'repeat', base_version: 5 }, 'INVALID_REF');
  rejects(store, { ...done, base_version: 5 }, 'OPEN_PROBLEMS');
  store.report(parseEvent({ ...resolve, ref: 'second', event_id: 'repair', base_version: 5 }));
  store.report({ ...done, base_version: 6 });
  assert.equal(store.get(task_id).status, 'done');
  assert.equal(store.get('other').open_problems.length, 1);
});

for (const result of ['failed', 'cancelled'] as const) {
  test(`matching ask only, second ask, ${result} while waiting retains history`, (t) => {
    const store = setup(t);
    for (const event of sample.slice(0, 4)) store.report(event);
    rejects(store, { ...answer, base_version: 4 }, 'INVALID_REF');
    store.report({ ...ask, base_version: 4 });
    rejects(store, { ...decision, event_id: 'new', base_version: 5 }, 'WAITING_FOR_ANSWER');
    rejects(store, { ...done, base_version: 5 }, 'WAITING_FOR_ANSWER');
    store.report({ ...answer, base_version: 5 });
    assert.equal(store.get(task_id).status, 'running');
    store.report({ ...ask, event_id: 'again', base_version: 6 });
    rejects(store, { ...answer, event_id: 'late', base_version: 7 }, 'INVALID_REF');
    assert.equal(store.get(task_id).pending_ask?.event_id, 'again');
    store.report(parseEvent({ ...done, result, evidence: undefined }));
    const state = store.get(task_id);
    assert.equal(state.status, result);
    assert.equal(state.pending_ask, null);
    assert.equal(state.next, null);
    assert.equal(state.open_problems.length, 1);
    assert.equal(state.events.length, 8);
    rejects(store, { ...progress, event_id: 'new', base_version: 8 }, 'TASK_ENDED');
  });
}

test('snapshot failure after event insert rolls back, busy writer fails without a gap', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sitrepd-store-'));
  const path = join(dir, 'test.sqlite');
  const store = setup(t, path);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  store.report(start);
  // This second connection only injects faults into an isolated test database.
  const faults = new DatabaseSync(path);
  try {
    faults.exec(`CREATE TRIGGER inject BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT, 'injected'); END`);
    assert.throws(() => store.report(progress), /injected/);
    assert.equal(store.get(task_id).events.length, 1);
    faults.exec('DROP TRIGGER inject; BEGIN IMMEDIATE;');
    rejects(store, progress, 'STORE_BUSY');
  } finally {
    faults.close();
  }
  assert.deepEqual(store.report(progress), { task_id, event_id: 'e02', seq: 2, version: 2, duplicate: false });
  assert.equal(store.get(task_id).version, 2);
});

test('cold backup after e05, restore and guard against unknown database versions', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sitrepd-store-'));
  const path = join(dir, 'source.sqlite');
  const backup = join(dir, 'backup.sqlite');
  const original = new Store(path);
  for (const event of sample.slice(0, 5)) original.report(event);
  const expected = original.get(task_id);
  original.close();
  copyFileSync(path, backup);
  const restored = setup(t, backup);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(restored.get(task_id), expected);
  assert.equal(restored.report(ask).seq, 6);

  const future = new DatabaseSync(path);
  assert.equal(future.prepare('PRAGMA user_version').get()?.user_version, 1);
  future.exec('PRAGMA user_version = 2');
  future.close();
  assert.throws(() => new Store(path), /不支持此数据库版本/);
});
