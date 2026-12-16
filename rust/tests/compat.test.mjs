// Build both CLIs first, then run 'node --test rust/tests/compat.test.mjs'.
// Only compare or copy files after the owning daemon has shut down.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseEvent } from '../../dist/src/protocol.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const commands = {
  ts: [process.execPath, join(root, 'dist/src/cli.js')],
  rust: [resolve(process.env.SITREPD_TEST_RUST
    || join(root, 'rust/target/release/sitrepd-rust' + (process.platform === 'win32' ? '.exe' : '')))],
};
const run = promisify(execFile);
const readSample = path => readFileSync(join(root, path), 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
const demo = readSample('demo/fusion.ndjson');
const legacy = readSample('tests/fixtures/legacy.ndjson');
const byId = id => '/api/tasks/' + encodeURIComponent(id);
const reverseKeys = event => Object.fromEntries(Object.entries(event).reverse());

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sitrepd-compat-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await promisify(probe.close.bind(probe))();
  return port;
}

async function serve(backend, dir, action) {
  mkdirSync(dir, { recursive: true });
  const [bin, ...args] = commands[backend];
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const target = ['--port', String(port), '--data-dir', dir];
  const options = {
    cwd: dir, windowsHide: true,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, SSH_TTY: 'test',
      HOME: dir, USERPROFILE: dir, TMP: dir, TEMP: dir, TMPDIR: dir,
    },
  };
  const child = spawn(bin, [...args, 'serve', '--daemon', '--stale-seconds', '53', ...target], options);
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
    const token = readFileSync(join(dir, 'write.token'), 'utf8').trim();
    const request = async (path, status = 200, options = {}) => {
      const res = await fetch(base + path, { signal: AbortSignal.timeout(4000), redirect: 'error', ...options });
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
    const health = await request('/api/health');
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
    return await action({ get: request, post, index, token, base });
  } finally {
    try {
      if (ready) {
        await run(bin, [...args, 'down', ...target], { ...options, timeout: 12_000 });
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
  mkdirSync(to);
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
    const events = all('SELECT * FROM events ORDER BY task_id, seq');
    const tasks = all('SELECT * FROM tasks ORDER BY task_id').map(row => ({
      ...row, snapshot: JSON.parse(row.snapshot),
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

for (const [writer, reader] of [['ts', 'rust'], ['rust', 'ts']]) {
  test(writer + ' → ' + reader + ' → ' + writer + ' cold database, append and exact retries', async t => {
    const dir = sandbox(t);
    const first = join(dir, 'first'), second = join(dir, 'second'), third = join(dir, 'third');
    const path = byId('docs-move');
    const before = await serve(writer, first, async ({ get, post }) => {
      for (const event of demo.slice(0, 5)) await post(event);
      return get(path);
    });
    const prefix = inspect(first);
    coldCopy(first, second);
    const after = await serve(reader, second, async ({ get, post }) => {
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
    assert.deepEqual(complete.events.map(e => e.payload), demo.map(e => JSON.stringify(parseEvent(e))));
    assert.equal(after.status, 'done');
    assert.equal(after.version, 15);
    coldCopy(second, third);
    await serve(writer, third, async ({ get, post }) => {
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

async function exercise({ get, post, index, token, base }) {
  const trace = [];
  const reject = async (request, code) => {
    const result = await request;
    assert.equal(result.error.code, code);
    trace.push(result);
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
    trace.push({ state, tasks: await index() });
  };
  const start = legacy[0];
  await reject(post(start, 401, { authorization: 'Bearer invalid' }), 'UNAUTHORIZED');
  await reject(post(start, 403, { origin: base }), 'READ_ONLY');
  await reject(post(start, 403, { 'sec-fetch-site': 'cross-site' }), 'BAD_ORIGIN');
  await reject(post(start, 415, { 'content-type': 'text/plain' }), 'CONTENT_TYPE');
  await reject(post('{', 400), 'INVALID_JSON');
  await reject(post(' '.repeat(16385), 413), 'PAYLOAD_TOO_LARGE');
  await reject(post({ ...start, files: [token] }, 400), 'INVALID_EVENT');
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
  ]) await reject(post({ ...start, ...extra }, 400), 'INVALID_EVENT');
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
      await reject(post({ ...event, ref: 'e01' }, 409), 'INVALID_REF');
      await reject(post({ ...legacy[7], base_version: 4 }, 409), 'OPEN_PROBLEMS');
    } else if (i === 6) {
      await reject(post({ ...legacy[7], base_version: 6 }, 409), 'WAITING_FOR_ANSWER');
      await reject(post({ ...event, ref: 'e01' }, 409), 'INVALID_REF');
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

  // The SQLite TEXT projection and the JSON snapshot differ in Node 22
  // when a project contains NUL. Compare only the parent projection that way.
  await commit({ ...start, task_id: 'nul', project: 'A\0B' });
  const linked = { ...start, task_id: 'nul.child', parent_task: 'nul' };
  await reject(post({ ...linked, project: 'A\0B' }, 409), 'INVALID_PARENT_TASK');
  await commit({ ...linked, project: 'A' });
  await commit({ ...start, task_id: 'nul2', project: '\0B' });
  await commit({ ...start, task_id: 'nul2.child', project: 'other', parent_task: 'nul2' });
  return trace;
}

test('same HTTP input produces equal rejections, transitions, summaries, schema and event bytes', async t => {
  const dir = sandbox(t);
  async function record(backend) {
    const path = join(dir, backend);
    const trace = await serve(backend, path, exercise);
    const db = inspect(path);
    for (const { payload } of db.events) {
      assert.equal(payload, JSON.stringify(parseEvent(JSON.parse(payload))));
    }
    return normalized({ trace, db });
  }
  assert.deepEqual(await record('rust'), await record('ts'));
});

test('pre-isolation v1 recovery is read-only, versioned, and survives appending', async t => {
  const dir = sandbox(t);
  const seed = join(dir, 'seed');
  const events = [
    { ...legacy[0], subtopic: 'A' },
    { ...legacy[1], session: 's2', actor: 'owner' },
    { ...legacy[2], subagent: 'qa', subtopic: 'B', actor: 'worker', next: 'branch' },
  ];
  await serve('ts', seed, async ({ post }) => {
    for (const event of events) await post(event);
  });
  inspect(seed, db => db.exec("UPDATE tasks SET snapshot = json_set(" +
    "json_remove(snapshot, '$.subtopic', '$.subagent_states', '$.last_stage', '$.stage_count', '$.problem_counts')," +
    " '$.actor', 'worker', '$.next', 'branch')"));
  const old = inspect(seed);
  async function recover(backend) {
    const path = join(dir, backend);
    coldCopy(seed, path);
    const id = byId(events[0].task_id);
    const recovered = await serve(backend, path, async ({ get, post }) => {
      const result = await get(id);
      assert.equal(result.actor, 'owner');
      assert.equal(result.next, events[1].next);
      assert.equal(result.subtopic, 's2');
      assert.equal(result.stage_count, 2);
      assert.equal(result.subagent_states.qa.actor, 'worker');
      assert.deepEqual(result.problem_counts, { open: 1, closed: 0 });
      assert.equal((await post(events[2])).duplicate, true);
      assert.deepEqual(await get(id), result);
      return result;
    });
    assert.deepEqual(inspect(path), old);
    const appended = await serve(backend, path, async ({ get, post }) => {
      await post(legacy[3]);
      await post(legacy[4]);
      const result = await get(id);
      assert.deepEqual(result.events.slice(0, 3), recovered.events);
      assert.deepEqual(result.problem_counts, { open: 0, closed: 1 });
      assert.equal(result.subtopic, 's2');
      return result;
    });
    return { recovered, appended: normalized(appended), db: normalized(inspect(path)) };
  }
  assert.deepEqual(await recover('rust'), await recover('ts'));
});

test('complete v1 totals are authoritative and legacy branch control is read-only', async t => {
  const dir = sandbox(t);
  const seed = join(dir, 'seed');
  const phases = [
    { ...legacy[0], task_id: 'phases', subtopic: 'A' },
    { ...legacy[1], task_id: 'phases', subtopic: 'B', subagent: 'qa' },
    { ...legacy[1], task_id: 'phases', subtopic: 'A', base_version: 2, event_id: 'e03' },
  ];
  await serve('ts', seed, async ({ post, get }) => {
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
  async function read(backend) {
    const path = join(dir, backend);
    coldCopy(seed, path);
    const result = await serve(backend, path, async ({ get, post, index }) => {
      const tasks = await index();
      const phasesState = await get(byId('phases'));
      assert.equal(tasks.find(task => task.task_id === 'phases').stage_count, 3);
      assert.equal(phasesState.stage_count, 3);
      assert.equal((await post(phases[1])).duplicate, true);
      const controls = await get(byId('docs-legacy'));
      assert.equal(controls.subagent_states.historical.event_id, 'e07');
      assert.equal(controls.subagent_states['finish-only'], undefined);
      assert.deepEqual(controls.last_event, controls.events[7]);
      for (const { seq, received_at, ...event } of controls.events.slice(5)) {
        assert.equal(event.subagent, seq === 8 ? 'finish-only' : 'historical');
        assert.equal((await post(event, 403)).error.code, 'SUBAGENT_FORBIDDEN');
      }
      assert.deepEqual(await get(byId('docs-legacy')), controls);
      return { tasks, phasesState, controls };
    });
    assert.deepEqual(inspect(path), old);
    return result;
  }
  assert.deepEqual(await read('rust'), await read('ts'));
});
