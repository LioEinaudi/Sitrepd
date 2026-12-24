import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { Agent, createServer, request } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { promisify } from 'node:util';
import {
  TestClient, bearer, executable, forward, freePort, getHealth, privateTempDir, readToken, relayProof, stopDaemon,
} from '../../dist/tests/backend.js';

const rollover = (task_id, request_id = 'next') => ({
  v: 1, task_id, request_id, base_version: 1, actor: 'lead', summary: 'Built',
  evidence: 'Checks passed', goal: 'Deploy', next: 'Prepare',
});

async function fixture(t) {
  const home = await realpath(privateTempDir());
  const cwd = join(home, 'project'), dataDir = join(home, 'data');
  const port = await freePort(), http = new TestClient({ dataDir, port });
  const env = {
    HOME: home, USERPROFILE: home, TEMP: home, TMP: home, TMPDIR: home,
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    SITREPD_PORT: String(port), SITREPD_DATA_DIR: dataDir,
  };
  const cli = (...args) => promisify(execFile)(executable, args, { env, cwd, windowsHide: true, timeout: 20000 });
  const json = async (...args) => JSON.parse((await cli(...args, '--json')).stdout);
  t.after(async () => {
    if (await getHealth(http.endpoint)) await stopDaemon(http.endpoint);
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  });
  await mkdir(cwd);
  await cli('up', '--session-trace');
  const { database_id } = await getHealth(http.endpoint);
  const start = task_id => http.report({ v: 1, task_id, event_id: 'first', type: 'start',
    actor: 'lead', base_version: 0, project: 'App', text: 'Build', next: 'Check' });
  const run = (...flags) => json('rollover', '--request-id', 'next',
    '--expect-database', database_id, '--base-version', '1', '--actor', 'lead', '--summary', 'Built',
    '--evidence', 'Checks passed', '--goal', 'Deploy', '--next', 'Prepare', ...flags);
  const post = async body => {
    const response = await fetch(http.url + 'api/rollover', {
      method: 'POST', headers: { ...bearer(dataDir, 'report'), 'content-type': 'application/json' },
      body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    return { status: response.status, data: await response.json() };
  };
  const pointer = async () => JSON.parse(await readFile(join(cwd, '.sitrepd/current.json'), 'utf8'));
  return { http, dataDir, start, post, run, json, cli, pointer };
}

test('concurrent replays return one pair, and distinct requests on a single version have one winner', async t => {
  const { start, post, http } = await fixture(t);
  for (const source of ['identical', 'distinct']) {
    await start(source);
    const replies = await Promise.all(Array.from({ length: 12 }, (_, i) =>
      post(rollover(source, source === 'identical' ? 'same' : 'attempt-' + i))));
    const winners = replies.filter(r => r.status === 200 && r.data.duplicate === false);
    assert.equal(winners.length, 1);
    const { finish, start: successor } = winners[0].data;
    assert.equal(finish.seq, 2);
    assert.equal(successor.seq, 1);
    for (const reply of replies.filter(r => r !== winners[0])) {
      if (source === 'identical') {
        assert.equal(reply.status, 200);
        assert.deepEqual(reply.data.finish, { ...finish, duplicate: true });
        assert.deepEqual(reply.data.start, { ...successor, duplicate: true });
        assert.equal(reply.data.duplicate, true);
      } else {
        assert.equal(reply.status, 409);
        assert.equal(reply.data.error.code, 'TASK_ENDED');
      }
    }
    const parent = await http.get(source), child = await http.get(successor.task_id);
    assert.deepEqual(parent.events.map(e => e.event_id), ['first', finish.event_id]);
    assert.deepEqual(child.events.map(e => e.event_id), [successor.event_id]);
    assert.equal(parent.updated_at, child.updated_at);
    assert.equal(child.parent_task, source);
    assert.equal((await http.list()).filter(row => row.parent_task === source).length, 1);
  }
  assert.equal((await http.list()).length, 4);
});

// Keep the session credential on the socket that answered its challenge.
async function sessionPost({ port, dataDir }, suffix, body) {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const send = (path, payload) => new Promise((resolve, reject) => {
    const req = request({ agent, hostname: '127.0.0.1', port, path, method: payload ? 'POST' : 'GET',
      headers: payload && { ...bearer(dataDir, 'session'), 'content-type': 'application/json' },
    }, resolve);
    req.on('error', reject).setTimeout(5000, () => req.destroy()).end(JSON.stringify(payload));
  });
  try {
    const nonce = randomBytes(16).toString('hex');
    const proof = await send('/api/auth/proof?scope=session&nonce=' + nonce);
    const expected = createHmac('sha256', readToken(dataDir, 'session'))
      .update(`sitrepd-v2-proof:session:${nonce}:${port}`).digest('hex');
    assert.ok(JSON.parse(await text(proof)).proof === expected);
    const result = await send('/api/session-links' + suffix, body);
    assert.ok(result.req.reusedSocket);
    const data = JSON.parse(await text(result));
    assert.equal(result.statusCode, 409);
    assert.equal(data.error.code, 'SESSION_LINK_CONFLICT');
  } finally {
    agent.destroy();
  }
}

test('only the original session can recover both rollover links across turns after a failed insert', async t => {
  const { http, dataDir, start, run, json, cli, post, pointer } = await fixture(t);
  const task_id = 'release', request_id = 'next', host = 'codex', native_session_id = 'main-thread';
  const trace = (turn, id = native_session_id) => run('--expect-task', task_id,
    '--session-host', host, '--native-session-id', id, '--turn-id', turn);
  const links = async task => (await json('session', 'list', '--task', task)).links;
  const sidecar = sql => {
    const db = new DatabaseSync(join(dataDir, 'session-links.sqlite'));
    try { db.exec(sql); } finally { db.close(); }
  };
  await cli('start', 'Build', '--project', 'App', '--task', task_id, '--next', 'Check',
    '--event-id', 'first', '--session-host', host, '--native-session-id', native_session_id, '--no-open');
  sidecar(`CREATE TRIGGER fail_start BEFORE INSERT ON session_links
    WHEN NEW.event_id LIKE 'ro-st-%' BEGIN SELECT RAISE(ABORT,'fault'); END;`);
  const first = await trace('one');
  assert.equal(first.duplicate, false);
  assert.equal(first.bound, true);
  assert.equal(first.session_warning, 'SESSION_LINK_NOT_SYNCED');
  const target = first.start.task_id;
  assert.equal((await pointer()).task_id, target);
  assert.equal((await http.get(task_id)).status, 'done');
  assert.equal((await http.get(target)).version, 1);
  assert.deepEqual((await links(task_id)).map(row => row.event_id), ['first']);
  assert.deepEqual(await links(target), []);
  sidecar('DROP TRIGGER fail_start');
  const pair = { task_id, request_id, host, native_session_id };
  await assert.rejects(trace('two', 'another'), /REQUEST_ID_CONFLICT/);
  for (const change of [{ native_session_id: 'another' }, { host: 'generic' }, { request_id: 'other' }]) {
    await sessionPost(http.endpoint, '/rollover', { ...pair, ...change });
  }
  const denySingle = async receipt => {
    for (const { task_id, event_id } of [receipt.finish, receipt.start]) {
      await sessionPost(http.endpoint, '', { task_id, event_id, host, native_session_id });
    }
  };
  await denySingle(first);
  const recovered = await trace('two');
  assert.equal(recovered.duplicate, true);
  assert.equal(recovered.bound, true);
  assert.equal(recovered.session_warning, undefined);
  assert.equal((await pointer()).task_id, target);
  const finish = (await links(task_id))[1];
  assert.equal(finish.turn_id, 'two');
  assert.equal((await links(target))[0].turn_id, 'two');
  sidecar("DELETE FROM session_links WHERE event_id LIKE 'ro-st-%'");
  await assert.rejects(trace('three', 'another'), /REQUEST_ID_CONFLICT/);
  assert.deepEqual(await links(target), []);
  assert.equal((await trace('three')).duplicate, true);
  assert.deepEqual((await links(task_id))[1], finish);
  const [restored] = await links(target);
  assert.equal(restored.turn_id, 'three');
  assert.equal((await trace('four')).duplicate, true);
  assert.deepEqual(await links(target), [restored]);
  assert.doesNotMatch(JSON.stringify([first, recovered, await http.get(target), await http.get(task_id)]),
    /native_session_id|turn_id|main-thread/);

  await start('untraced');
  const plain = await post(rollover('untraced'));
  assert.equal(plain.status, 200);
  await denySingle(plain.data);
  await sessionPost(http.endpoint, '/rollover', { ...pair, task_id: 'untraced' });
  assert.deepEqual(await links('untraced'), []);
  assert.deepEqual(await links(plain.data.start.task_id), []);
});

test('the server rechecks pending delivery after preflight and never waits on a concurrent flush', async t => {
  const { http, dataDir, start, post, run, json } = await fixture(t);
  await start('source');
  await start('other');
  await start('unrelated');
  const port = await freePort();
  const endpoint = ['--port', String(port)];
  const retry = id => run('--no-bind', '--task', id, ...endpoint);
  const paths = [];
  const relayGate = { interrupt: true };
  const relay = createServer(async (req, res) => {
    if (relayProof(req, res, dataDir)) return;
    paths.push(req.url);
    const body = req.method === 'POST' ? await text(req) : undefined;
    if (req.url === relayGate.hold) {
      relayGate.arrived.resolve();
      await relayGate.release.promise;
      if (res.destroyed) return;
    }
    if (req.url === '/api/events' && relayGate.interrupt) return res.destroy();
    const response = await forward(req, http, body);
    const data = await response.json();
    if (req.url === '/api/health/full') data.port = port;
    res.writeHead(response.status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
  }).listen(port, '127.0.0.1');
  await once(relay, 'listening');
  t.after(() => new Promise(resolve => relay.close(resolve)));
  async function holding(path, operation, check) {
    const arrived = Promise.withResolvers(), release = Promise.withResolvers();
    Object.assign(relayGate, { hold: path, arrived, release });
    const pending = operation();
    try {
      await Promise.race([arrived.promise, pending.then(() => assert.fail('Missing ' + path))]);
      await check();
    } finally {
      relayGate.hold = undefined;
      release.resolve();
    }
    return pending;
  }
  const enqueue = id => assert.rejects(
    json('progress', 'Measured', '--actor', 'lead', '--task', id, '--next', 'Verify', ...endpoint),
    err => JSON.parse(err.stderr).error.queued === true);
  // Create the actual guard first. A writer must be able to enqueue while the
  // rollover POST is in transit, before the server takes its shared guard.
  await enqueue('other');
  await holding('/api/rollover',
    () => assert.rejects(retry('source'), /PENDING_DELIVERY/),
    () => enqueue('source'));
  assert.equal((await http.get('source')).version, 1);
  relayGate.interrupt = false;
  // The flush holds an exclusive guard while waiting for an ordinary POST.
  // Even a different source with no pending reports must fail closed now.
  const flushed = await holding('/api/events', () => json('flush', ...endpoint), async () => {
    const busy = await post(rollover('unrelated'));
    assert.equal(busy.status, 409);
    assert.equal(busy.data.error.code, 'PENDING_DELIVERY');
    assert.equal((await http.get('unrelated')).version, 1);
  });
  assert.equal(flushed.confirmed, 2);
  assert.equal((await http.get('source')).version, 2);

  // An earlier in-flight update can end up queued *after* a successful
  // rollover. An identical replay must recover the receipt without draining it.
  relayGate.interrupt = true;
  await holding('/api/events', () => enqueue('unrelated'), async () => {
    assert.equal((await post(rollover('unrelated'))).status, 200);
  });
  const dir = join(dataDir, 'outbox');
  const pending = async () => Promise.all((await readdir(dir)).filter(s => s.endsWith('.json'))
    .map(name => readFile(join(dir, name), 'utf8')));
  const before = await pending();
  assert.equal(before.length, 1);
  assert.equal(JSON.parse(before[0]).event.task_id, 'unrelated');
  paths.length = 0;
  const replay = await retry('unrelated');
  assert.equal(replay.duplicate, true);
  assert.deepEqual(paths.filter(path => path !== '/api/health/full'),
    ['/api/tasks/unrelated?after_seq=1', '/api/rollover']);
  assert.deepEqual(await pending(), before);
});
