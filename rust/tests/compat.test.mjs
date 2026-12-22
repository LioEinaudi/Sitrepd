// Run npm run build first, then run 'node --test rust/tests/compat.test.mjs'.
// Only compare or copy files after the owning daemon has shut down.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { executable, freePort, bearer, readToken, privateTempDir } from '../../dist/tests/backend.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const archive = JSON.parse(readFileSync(join(root, 'tests/fixtures/v0.2.0-fusion.json'), 'utf8'));
const run = promisify(execFile);
const readSample = path => readFileSync(join(root, path), 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
const demo = readSample('demo/fusion.ndjson');
const legacy = readSample('tests/fixtures/legacy.ndjson');
const expected = readSample('tests/fixtures/v0.2.0-events.ndjson');
const byId = id => '/api/tasks/' + encodeURIComponent(id);
const reverseKeys = event => Object.fromEntries(Object.entries(event).reverse());

function sandbox(t) {
  const dir = privateTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

async function serve(dir, action) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const port = await freePort();
  assert.notEqual(port, 4317);
  const base = 'http://127.0.0.1:' + port;
  const target = ['--port', String(port), '--data-dir', dir];
  const options = {
    cwd: dir, windowsHide: true,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, SSH_TTY: 'test',
      HOME: dir, USERPROFILE: dir, TMP: dir, TEMP: dir, TMPDIR: dir,
    },
  };
  const child = spawn(executable, ['serve', '--daemon', '--stale-seconds', '53', ...target], options);
  let failure = '';
  child.stderr.on('data', chunk => { failure += chunk; });
  const stopped = once(child, 'close');
  let ready = false;
  try {
    const [chunk] = await Promise.race([
      once(child.stdout, 'data', { signal: AbortSignal.timeout(10_000) }),
      stopped.then(() => { throw new Error(failure || 'Server exited at startup'); }),
    ]);
    assert.ok(chunk.toString().includes(base));
    ready = true;
    const token = readToken(dir, 'report');
    const request = async (path, status = 200, options = {}) => {
      const res = await fetch(base + path, {
        signal: AbortSignal.timeout(4000), redirect: 'error', headers: bearer(dir, 'read'), ...options,
      });
      const body = await res.json();
      assert.equal(res.status, status, path + ' ' + (body.error?.code ?? ''));
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('access-control-allow-origin'), null);
      assert.ok(res.headers.get('content-security-policy').includes("frame-ancestors 'none'"));
      return body;
    };
    const post = (event, status, headers = {}) => request('/api/events', status, {
      method: 'POST', body: typeof event === 'string' ? event : JSON.stringify(event),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers },
    });
    const health = await request('/api/health/full');
    assert.equal(health.ok, true);
    assert.equal(health.port, port);
    assert.equal(health.data_dir, dir);
    assert.match(health.build, /^[a-f0-9]{12}$/);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'daemon.json'), 'utf8')), {
      port, pid: health.pid, started_at: health.started_at, data_dir: dir,
    });
    const index = async () => {
      const { tasks, server_time, instance, ...flags } = await request('/api/tasks');
      assert.deepEqual(flags, { demo: false, stale_seconds: 53 });
      assert.equal(instance, health.instance);
      assert.ok(Number.isSafeInteger(server_time));
      // Validate ordering before normalizing independently generated timestamps.
      for (let i = 1; i < tasks.length; ++i) {
        const a = tasks[i - 1], b = tasks[i];
        assert.ok(a.updated_at > b.updated_at || (a.updated_at === b.updated_at && a.task_id < b.task_id));
      }
      return tasks.sort((a, b) => a.task_id.localeCompare(b.task_id));
    };
    const cli = (...args) => run(executable, [...args, ...target], { ...options, timeout: 12_000 });
    return await action({ get: request, post, index, token, base, cli });
  } finally {
    try {
      if (ready) {
        await run(executable, ['down', ...target], { ...options, timeout: 12_000 });
        assert.equal(existsSync(join(dir, 'daemon.json')), false);
      }
    } finally {
      if (child.exitCode === null && (!ready || existsSync(join(dir, 'daemon.json')))) child.kill();
      const [code] = await stopped;
      if (ready) assert.equal(code, 0, failure);
    }
  }
}

function coldCopy(from, to) {
  assert.equal(existsSync(join(from, 'daemon.json')), false);
  mkdirSync(to, { mode: 0o700 });
  for (const file of readdirSync(from).filter(name => /^sitrepd\.sqlite(?:-wal|-shm)?$/.test(name))) {
    copyFileSync(join(from, file), join(to, file));
  }
}

function inspect(dir, mutate) {
  assert.equal(existsSync(join(dir, 'daemon.json')), false);
  const db = new DatabaseSync(join(dir, 'sitrepd.sqlite'), { readOnly: !mutate });
  try {
    if (mutate) return mutate(db);
    const all = sql => db.prepare(sql).all();
    assert.equal(all('PRAGMA user_version')[0].user_version, 1);
    assert.equal(all('PRAGMA journal_mode')[0].journal_mode, 'wal');
    assert.equal(all('PRAGMA integrity_check')[0].integrity_check, 'ok');
    assert.deepEqual(all('PRAGMA foreign_key_check'), []);
    const schema = all('SELECT name, sql FROM sqlite_schema ORDER BY name');
    assert.deepEqual(all("SELECT sql FROM sqlite_schema WHERE type='table' ORDER BY rowid")
      .map(row => row.sql.replaceAll('\r\n', '\n')), archive.schema);
    const events = all('SELECT * FROM events ORDER BY task_id, seq');
    const tasks = all('SELECT * FROM tasks ORDER BY task_id').map(row => ({
      ...row, original: row.snapshot, snapshot: JSON.parse(row.snapshot),
    }));
    for (const { task_id, updated_at, snapshot } of tasks) {
      const history = events.filter(e => e.task_id === task_id);
      assert.equal(history.length, snapshot.version);
      assert.equal(updated_at, history.at(-1).received_at);
      assert.equal(snapshot.started_at, history[0].received_at);
      assert.equal(snapshot.updated_at, updated_at);
      history.forEach(({ seq, event_id, received_at, payload }, i) => {
        assert.equal(seq, i + 1);
        assert.equal(received_at, new Date(received_at).toISOString());
        const event = JSON.parse(payload);
        assert.equal(event.task_id, task_id);
        assert.equal(event.event_id, event_id);
        assert.equal(event.base_version, i);
      });
    }
    return { schema, events, tasks };
  } finally { db.close(); }
}

function normalized(value) {
  return JSON.parse(JSON.stringify(value, (key, v) => {
    if (!['started_at', 'updated_at', 'received_at'].includes(key)) return v;
    assert.equal(v, new Date(v).toISOString());
    return '<time>';
  }));
}

// The synthetic fixture is a logical dump from v0.2.0's TypeScript Store.
// It keeps the original schema text, payload bytes and snapshots at e05/e15.
// Rebuild a fresh cold database without executing any archived application.
function restoreArchivedPrefix(dir) {
  mkdirSync(dir, { mode: 0o700 });
  inspect(dir, db => {
    assert.equal(archive.user_version, 1);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE;');
    for (const sql of archive.schema) db.exec(sql);
    const insert = db.prepare('INSERT INTO events(task_id,seq,event_id,received_at,payload) VALUES(?,?,?,?,?)');
    for (const e of archive.events.slice(0, 5)) {
      insert.run(e.task_id, e.seq, e.event_id, e.received_at, e.payload);
    }
    const snapshot = archive.snapshots[5];
    const { task_id, updated_at } = JSON.parse(snapshot);
    db.prepare('INSERT INTO tasks(task_id,updated_at,snapshot) VALUES(?,?,?)').run(task_id, updated_at, snapshot);
    db.exec('PRAGMA user_version=1; COMMIT;');
  });
}

function publicState(snapshot, events) {
  const { last_stage, ...state } = snapshot;
  if (state.subtopic === null) delete state.subtopic;
  return { ...state, events };
}

function archivedState(seq) {
  return publicState(JSON.parse(archive.snapshots[seq]),
    archive.events.slice(0, seq).map(row => ({
      ...JSON.parse(row.payload), seq: row.seq, received_at: row.received_at,
    })));
}

for (const origin of ['v0.2.0 TypeScript', 'current Rust']) {
  test(origin + ' cold database → append → restore, with exact retries', async t => {
    const dir = sandbox(t);
    const first = join(dir, 'first'), second = join(dir, 'second'), third = join(dir, 'third');
    const path = byId('docs-move');
    let before = archivedState(5);
    if (origin === 'current Rust') {
      before = await serve(first, async ({ get, post }) => {
        for (const event of demo.slice(0, 5)) await post(event);
        return get(path);
      });
      assert.deepEqual(normalized(before), normalized(archivedState(5)));
    } else {
      restoreArchivedPrefix(first);
    }
    const prefix = inspect(first);
    coldCopy(first, second);
    const credential = randomBytes(32).toString('hex');
    const tokenFile = join(second, 'write.token');
    writeFileSync(tokenFile, credential, { mode: 0o600, flag: 'wx' });
    const after = await serve(second, async ({ get, post }) => {
      assert.ok(readFileSync(tokenFile, 'utf8') === credential, 'Opening an existing database rotated its token');
      assert.deepEqual(await get(path), before);
      assert.deepEqual(await post(reverseKeys(demo[4])), {
        task_id: 'docs-move', event_id: 'e05', seq: 5, version: 5, duplicate: true,
      });
      for (const event of demo.slice(5)) await post(reverseKeys(event));
      return get(path);
    });
    const complete = inspect(second);
    assert.deepEqual(complete.schema, prefix.schema);
    assert.deepEqual(complete.events.slice(0, 5), prefix.events);
    assert.deepEqual(complete.events.map(e => e.payload), archive.events.map(e => e.payload));
    assert.deepEqual(normalized(complete.tasks[0].snapshot), normalized(JSON.parse(archive.snapshots[15])));
    assert.deepEqual(normalized(after), normalized(archivedState(15)));
    assert.equal(after.status, 'done');
    assert.equal(after.version, 15);
    coldCopy(second, third);
    await serve(third, async ({ get, post }) => {
      assert.deepEqual(await get(path), after);
      for (const [i, event] of demo.entries()) {
        assert.deepEqual(await post(event), {
          task_id: event.task_id, event_id: event.event_id, seq: i + 1, version: 15, duplicate: true,
        });
      }
      assert.deepEqual(await get(path), after);
    });
    assert.deepEqual(inspect(third), complete);
  });
}

function summary(state) {
  const { task_id, goal, actor, version, status, updated_at, started_at, next, stage_count } = state;
  const result = { task_id, goal, actor, version, status, updated_at, started_at, next, stage_count,
    open_problems: state.problem_counts.open, closed_problems: state.problem_counts.closed };
  if (state.project !== undefined) result.project = state.project;
  if (state.parent_task !== undefined) result.parent_task = state.parent_task;
  if (status === 'done') {
    const proof = [...state.last_event.evidence];
    result.evidence = proof.length > 120 ? proof.slice(0, 119).join('') + '…' : state.last_event.evidence;
  }
  return result;
}

const errors = {
  UNAUTHORIZED: '需要有效凭据',
  SECRET_DETECTED: 'sitrepd_credential',
  READ_ONLY: '浏览器只读',
  CONTENT_TYPE: '仅接受 application/json',
  INVALID_JSON: '请提交 UTF-8 JSON',
  PAYLOAD_TOO_LARGE: '单条简报不能超过 16 KiB',
  INVALID_EVENT: '事件格式错误或包含不允许的字段',
  UNSUPPORTED_VERSION: '仅支持协议 v=1',
  TASK_NOT_FOUND: '未找到此任务',
  INVALID_QUERY: '无效的 task_id 或 after_seq',
  SUBAGENT_FORBIDDEN: '子 Agent 不能直接结束主任务或变更主任务待答状态，请提交分支进展并由主 Agent 汇总',
  EVENT_ID_CONFLICT: '相同事件 ID 已用于不同内容',
  VERSION_CONFLICT: '请用 get_task 同步版本后再提交',
  INVALID_PARENT_ID: 'parent_id 必须指向本任务已存在的事件',
  INVALID_PARENT_TASK: 'parent_task 必须指向已有任务，双方指定项目时须属于同一项目',
  OPEN_PROBLEMS: '尚有未解决的问题，不能标为完成',
  WAITING_FOR_ANSWER: '待答期间只可答复、失败或取消',
  TASK_ENDED: '已结束的任务不能追加简报',
};

async function exercise({ get, post, index, token, base }) {
  const states = new Map();
  let step = 0;
  const reject = async (request, code, message = errors[code]) => {
    const version = ['EVENT_ID_CONFLICT', 'VERSION_CONFLICT'].includes(code) ? { version: 1 } : {};
    assert.deepEqual(await request, { error: { code, message, ...version } });
  };
  const commit = async event => {
    const { task_id, event_id, base_version } = event;
    const seq = base_version + 1;
    const ack = await post(reverseKeys(event));
    assert.deepEqual(ack, { task_id, event_id, seq, version: seq, duplicate: false });
    const state = await get(byId(task_id));
    assert.equal(state.version, seq);
    assert.equal(state.events.length, seq);
    assert.deepEqual(state.last_event, state.events.at(-1));
    const { received_at, ...stored } = state.last_event;
    assert.equal(received_at, state.updated_at);
    assert.deepEqual(stored, { ...event, seq });
    const high = await get(byId(task_id) + '?after_seq=9007199254740991');
    assert.deepEqual(high, { ...state, events: [] });
    const { payload, snapshot } = expected[step++];
    assert.deepEqual(JSON.parse(payload), event);
    const events = [...(states.get(task_id)?.events ?? []), snapshot.last_event];
    states.set(task_id, publicState(snapshot, events));
    assert.deepEqual(normalized(state), states.get(task_id));
    const summaries = [...states.values()].map(summary).sort((a, b) => a.task_id.localeCompare(b.task_id));
    assert.deepEqual(normalized(await index()), summaries);
  };
  const start = legacy[0];
  await reject(post(start, 401, { authorization: 'Bearer invalid' }), 'UNAUTHORIZED');
  await reject(post(start, 403, { origin: base }), 'READ_ONLY');
  await reject(post(start, 403, { 'sec-fetch-site': 'cross-site' }), 'READ_ONLY');
  await reject(post(start, 415, { 'content-type': 'text/plain' }), 'CONTENT_TYPE');
  await reject(post('{', 400), 'INVALID_JSON');
  await reject(post('{"v":1,"text":"\\ud800"}', 400), 'INVALID_JSON');
  await reject(post(' '.repeat(16385), 413), 'PAYLOAD_TOO_LARGE');
  await reject(post({ ...start, files: [token] }, 400), 'SECRET_DETECTED');
  await reject(post({ ...start, v: 2 }, 400), 'UNSUPPORTED_VERSION');
  await reject(get('/api/tasks/missing', 404), 'TASK_NOT_FOUND');
  for (const query of ['?x=1', '?after_seq=', '?after_seq=-1', '?after_seq=9007199254740992',
    '?after_seq=1&after_seq=2', '?after_seq=1.5']) {
    await reject(get('/api/tasks/t' + query, 400), 'INVALID_QUERY');
  }
  for (const extra of [
    { subagent: 'branch' }, { task_id: '..' }, { actor: '😀'.repeat(33) }, { text: '\ufeff\t ' },
    { detail: 'x'.repeat(4001) }, { files: Array(21).fill('f') }, { parent_id: 'e' },
    { base_version: -1 }, { base_version: 2 ** 53 }, { session: null }, { ['__proto__']: 'x' },
  ]) {
    const key = Object.keys(extra)[0];
    const message = ['subagent', 'parent_id', '__proto__'].includes(key)
      ? errors.INVALID_EVENT : '请检查字段 ' + key + ' 的类型、长度或取值';
    await reject(post({ ...start, ...extra }, 400), 'INVALID_EVENT', message);
  }
  for (const type of ['ask', 'answer', 'finish']) {
    await reject(post({ type, v: 2, subagent: null }, 403), 'SUBAGENT_FORBIDDEN');
  }
  assert.deepEqual(await index(), []);
  for (const [i, event] of legacy.entries()) {
    if (i === 1) {
      await reject(post({ ...start, text: 'changed' }, 409), 'EVENT_ID_CONFLICT');
      await reject(post({ ...event, base_version: 0, parent_id: 'missing' }, 409), 'VERSION_CONFLICT');
      await reject(post({ ...event, parent_id: 'missing' }, 409), 'INVALID_PARENT_ID');
    } else if (i === 4) {
      await reject(post({ ...event, ref: 'e01' }, 409), 'INVALID_REF', 'ref 必须指向本任务尚未解决的 problem');
      await reject(post({ ...legacy[7], base_version: 4 }, 409), 'OPEN_PROBLEMS');
    } else if (i === 6) {
      await reject(post({ ...legacy[7], base_version: 6 }, 409), 'WAITING_FOR_ANSWER');
      await reject(post({ ...event, ref: 'e01' }, 409), 'INVALID_REF', 'ref 必须指向当前待答的 ask');
    }
    await commit(event);
  }
  await reject(post({ ...legacy[1], event_id: 'late', base_version: 8 }, 409), 'TASK_ENDED');
  const parent = { ...start, task_id: '-project:1', project: '迁移', subtopic: 'A' };
  const child = { ...parent, task_id: '-child:1', parent_task: parent.task_id,
    actor: '😀'.repeat(32), detail: '  注释\n\u0001 ', session: 's', files: ['文件', 'a\\b'] };
  await reject(post(child, 409), 'INVALID_PARENT_TASK');
  await commit(parent);
  await reject(post({ ...child, project: 'elsewhere' }, 409), 'INVALID_PARENT_TASK');
  await commit(child);
  for (const [i, event] of legacy.slice(1, 5).entries()) {
    await commit({ ...event, task_id: child.task_id, actor: 'worker', subagent: '__proto__',
      subtopic: 'B', ...(i === 2 && { outcome: 'dropped', parent_id: 'e03' }) });
  }
  const state = await get(byId(child.task_id) + '?after_seq=4');
  assert.equal(state.actor, child.actor);
  assert.equal(state.subtopic, 'A');
  assert.equal(state.stage_count, 1);
  assert.equal(state.subagent_states.__proto__.outcome, 'adopted');
  assert.equal(state.events[0].outcome, undefined);
  await commit({ ...legacy[7], task_id: child.task_id, base_version: 5, evidence: '😀'.repeat(121) });

  // Only Node 22's historical parent projection truncated a project at NUL.
  await commit({ ...start, task_id: 'nul', project: 'A\0B' });
  const linked = { ...start, task_id: 'nul.child', parent_task: 'nul' };
  await reject(post({ ...linked, project: 'A\0B' }, 409), 'INVALID_PARENT_TASK');
  await commit({ ...linked, project: 'A' });
  await commit({ ...start, task_id: 'nul2', project: '\0B' });
  await commit({ ...start, task_id: 'nul2.child', project: 'other', parent_task: 'nul2' });
  assert.equal(step, expected.length);
}

test('v0.2.0 rejections, transitions, summaries, schema and event bytes', async t => {
  const path = sandbox(t);
  await serve(path, exercise);
  const db = inspect(path);
  const archived = new Map();
  for (const { payload, snapshot } of expected) {
    const { task_id, version, last_event } = snapshot;
    archived.set(task_id, snapshot);
    const row = db.events.find(e => e.task_id === task_id && e.seq === version);
    assert.equal(row.event_id, last_event.event_id);
    assert.equal(row.payload, payload);
  }
  assert.equal(db.events.length, expected.length);
  assert.equal(db.tasks.length, archived.size);
  for (const task of db.tasks) {
    assert.deepEqual(normalized(task.snapshot), archived.get(task.task_id));
  }
});

test('pre-isolation v1 recovery is read-only, versioned, and survives appending', async t => {
  const dir = sandbox(t);
  const seed = join(dir, 'seed');
  const events = [
    { ...legacy[0], subtopic: 'A' },
    { ...legacy[1], session: 's2', actor: 'owner' },
    { ...legacy[2], subagent: 'qa', subtopic: 'B', actor: 'worker', next: 'branch' },
  ];
  await serve(seed, async ({ post }) => {
    for (const event of events) await post(event);
  });
  inspect(seed, db => db.exec("UPDATE tasks SET snapshot = json_set(" +
    "json_remove(snapshot, '$.subtopic', '$.subagent_states', '$.last_stage', '$.stage_count', '$.problem_counts')," +
    " '$.actor', 'worker', '$.next', 'branch')"));
  const old = inspect(seed);
  const path = join(dir, 'copy');
  coldCopy(seed, path);
  const id = byId(events[0].task_id);
  const history = events.map((event, i) => ({ ...event, seq: i + 1, received_at: old.events[i].received_at }));
  const qa = {
    actor: 'worker', seq: 3, event_id: 'e03', text: events[2].text,
    next: 'branch', updated_at: history[2].received_at,
  };
  const recovered = await serve(path, async ({ get, post }) => {
    const result = await get(id);
    assert.deepEqual(result, {
      task_id: events[0].task_id, goal: events[0].text, version: 3, status: 'running',
      actor: 'owner', next: events[1].next, subtopic: 's2', stage_count: 2,
      started_at: history[0].received_at, updated_at: history[2].received_at,
      subagent_states: { qa }, problem_counts: { open: 1, closed: 0 },
      open_problems: [history[2]], pending_ask: null, last_event: history[2], events: history,
    });
    assert.equal((await post(events[2])).duplicate, true);
    assert.deepEqual(await get(id), result);
    return result;
  });
  assert.deepEqual(inspect(path), old);
  // An unlabelled main decision starts a new canvas stage while retaining
  // the last named main phase. The following resolve attaches to that stage.
  const after = { ...expected[4].snapshot, subtopic: 's2', stage_count: 3, subagent_states: normalized({ qa }) };
  const appended = await serve(path, async ({ get, post }) => {
    await post(legacy[3]);
    await post(legacy[4]);
    const result = await get(id);
    assert.deepEqual(result.events.slice(0, 3), recovered.events);
    assert.deepEqual(result.subagent_states, { qa });
    assert.deepEqual(normalized(result), publicState(after, [
      ...normalized(history), expected[3].snapshot.last_event, expected[4].snapshot.last_event,
    ]));
    return result;
  });
  const final = inspect(path);
  assert.deepEqual(final.events.slice(0, 3), old.events);
  assert.deepEqual(final.events.slice(3).map(row => row.payload), expected.slice(3, 5).map(e => e.payload));
  assert.deepEqual(normalized(final.tasks[0].snapshot), after);
  assert.deepEqual(publicState(final.tasks[0].snapshot, appended.events), appended);
});

test('complete v1 totals are authoritative and legacy branch control is read-only', async t => {
  const dir = sandbox(t);
  const seed = join(dir, 'seed');
  const phases = [
    { ...legacy[0], task_id: 'phases', subtopic: 'A' },
    { ...legacy[1], task_id: 'phases', subtopic: 'B', subagent: 'qa' },
    { ...legacy[1], task_id: 'phases', subtopic: 'A', base_version: 2, event_id: 'e03' },
  ];
  await serve(seed, async ({ post, get }) => {
    for (const event of [...phases, ...legacy]) await post(event);
    assert.equal((await get(byId('phases'))).stage_count, 1);
  });
  // A writer that counted parentless branches persisted three stages.
  // Earlier writers also allowed ask/answer/finish with subagent labels.
  inspect(seed, db => db.exec(
    "UPDATE tasks SET snapshot=json_set(snapshot, '$.stage_count', 3) WHERE task_id='phases';" +
    "UPDATE events SET payload=json_set(payload, '$.subagent', 'historical') " +
    " WHERE task_id='docs-legacy' AND seq IN (6,7);" +
    "UPDATE events SET payload=json_set(payload, '$.subagent', 'finish-only') " +
    " WHERE task_id='docs-legacy' AND seq=8;" +
    "UPDATE tasks SET snapshot=json_set(json_remove(snapshot, '$.subtopic'), " +
    " '$.last_event.subagent', 'finish-only') WHERE task_id='docs-legacy';"
  ));
  const old = inspect(seed);
  const path = join(dir, 'copy');
  coldCopy(seed, path);
  await serve(path, async ({ get, post, index, cli }) => {
    const tasks = await index();
    const phasesState = await get(byId('phases'));
    assert.equal(tasks.find(task => task.task_id === 'phases').stage_count, 3);
    assert.equal(phasesState.stage_count, 3);
    assert.equal((await post(phases[1])).duplicate, true);
    const controls = await get(byId('docs-legacy'));
    const history = expected.slice(0, 8).map(({ snapshot: { last_event } }) => ({
      ...last_event, ...(last_event.seq >= 6 && { subagent: last_event.seq === 8 ? 'finish-only' : 'historical' }),
    }));
    const answer = history[6];
    assert.deepEqual(normalized(controls), publicState({
      ...expected[7].snapshot, last_event: history[7],
      subagent_states: { historical: {
        event_id: 'e07', seq: 7, actor: answer.actor, text: answer.text, next: answer.next,
        updated_at: answer.received_at,
      } },
    }, history));
    assert.equal(controls.subagent_states.historical.updated_at, controls.events[6].received_at);
    assert.equal(controls.subagent_states['finish-only'], undefined);
    assert.deepEqual(controls.last_event, controls.events[7]);
    assert.deepEqual(tasks, [summary(controls), summary(phasesState)]);
    const output = join(dir, 'legacy.json');
    await cli('export', '--task', 'docs-legacy', '--nodes', '6-8', '--out', output);
    const { nodes } = JSON.parse(readFileSync(output, 'utf8'));
    assert.deepEqual(nodes.map(n => [n.type, n.subagent]), [
      ['ask', 'historical'], ['answer', 'historical'], ['finish', 'finish-only'],
    ]);
    for (const { seq, received_at, ...event } of controls.events.slice(5)) {
      assert.equal(event.subagent, seq === 8 ? 'finish-only' : 'historical');
      assert.equal((await post(event, 403)).error.code, 'SUBAGENT_FORBIDDEN');
    }
    assert.deepEqual(await get(byId('docs-legacy')), controls);
  });
  assert.deepEqual(inspect(path), old);
});
