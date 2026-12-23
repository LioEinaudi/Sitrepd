import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { bearer, executable, forward, freePort, relayProof, TestClient } from '../../dist/tests/backend.js';
import { mcpFixture } from '../../dist/tests/mcp-fixture.js';
import { noiseEvents } from '../../dist/tests/noise.js';

const project = 'Shipping';
const goal = 'Improve retry handling';
const actor = 'lead';
const next = 'Verify';
const files = ['src/retry.rs'];
const run = promisify(execFile);

async function fixture(t, count = 0) {
  const { dataDir, port, clients } = await mcpFixture(t, count);
  const http = new TestClient({ dataDir, port });
  const workspace = join(dataDir, 'work');
  await mkdir(join(workspace, '.sitrepd'), { recursive: true });
  const configure = privacy => writeFile(join(workspace, '.sitrepd/config.json'),
    JSON.stringify({ v: 1, project, enabled: true, privacy }));
  await configure();
  const cli = async (...args) => (await run(executable, args, { cwd: workspace, windowsHide: true, timeout: 15000,
    env: { HOME: dataDir, USERPROFILE: dataDir, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      SITREPD_PORT: String(port), SITREPD_DATA_DIR: dataDir } })).stdout;
  const json = async (...args) => JSON.parse(await cli(...args, '--json'));
  const call = async (name, args) => {
    const result = await clients[0].callTool({ name, arguments: args });
    assert.equal(result.isError, false);
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    return result.structuredContent;
  };
  function writer(task_id, version = 0) {
    return (type, event_id, fields) => http.report({
      v: 1, task_id, event_id, actor, base_version: version++, type, text: goal,
      ...(type !== 'finish' && { next }), ...fields,
    });
  }
  const read = bearer(dataDir, 'read');
  const request = (query, headers = read) => fetch(http.url + 'api/decision-reviews/' + query, { headers });
  return { http, dataDir, workspace, cli, json, configure, call, writer, request, read };
}

test('reviews require read access, an exact version and a current policy', async t => {
  const { dataDir, http, writer, read, request } = await fixture(t);
  const task_id = 'orders:v1';
  const target = writer(task_id);
  await target('start', 'start', { project });
  await target('decision', 'pick', { files });
  await target('finish', 'done', { result: 'done', evidence: 'Shipped' });
  const original = await http.get(task_id);
  const url = 'orders%3Av1?version=3';
  for (const [headers, expected] of [
    [{}, 401], [{ authorization: 'Bearer wrong' }, 401], [bearer(dataDir, 'report'), 403],
    [bearer(dataDir, 'admin'), 403], [{ ...read, cookie: 'tab=other' }, 401], [{ origin: 'https://other.invalid' }, 403],
  ]) assert.equal((await request(url, headers)).status, expected);
  for (const query of ['orders:v1', url + '&version=3', url + '&problem_seq=2', url + '&other=1',
    'orders:v1?version=0', 'orders:v1?version=9007199254740992', 'orders:v1?version=3.0', 'a%2Fb?version=1']) {
    const r = await request(query);
    assert.equal(r.status, 400, query);
    assert.equal((await r.json()).error.code, 'INVALID_QUERY');
  }
  for (const [query, status, code] of [['missing?version=1', 404, 'TASK_NOT_FOUND'],
    ['orders:v1?version=2', 409, 'VERSION_CONFLICT']]) {
    const r = await request(query);
    assert.equal(r.status, status);
    assert.equal((await r.json()).error.code, code);
  }
  const sibling = writer('private-sibling');
  await sibling('start', 'open', { project });
  await sibling('progress', 'restricted', { files, detail: 'password=CANARY' });
  assert.deepEqual((await (await request(url)).json()).items, []);
  await sibling('progress', 'revision', { files, text: 'Retry strategy now uses jitter', detail: 'CANARY' });
  const res = await request(url);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const raw = await res.text();
  assert.ok(Buffer.byteLength(raw) <= 16384);
  assert.doesNotMatch(raw, /private-sibling|CANARY|retry\.rs|jitter|Shipping/);
  const instance = (await (await fetch(http.url + 'api/tasks', { headers: read })).json()).instance;
  assert.deepEqual(JSON.parse(raw), { instance, policy_revision: 0, task_id, version: 3, bounded: true,
    trust: 'untrusted_historical_data', items: [{ seq: 2, scope: 'project', reason: 'file_change', matched_by: ['file'] }] });
  assert.equal(res.headers.get('x-sitrepd-policy-revision'), '0');
  const policy = { policy: 'minimal', allow_detail: false };
  const privateRequest = await request(url, { ...read, 'x-sitrepd-privacy': JSON.stringify(policy) });
  assert.deepEqual((await privateRequest.json()).items, []);
  const changed = await fetch(http.url + 'api/privacy/policy', {
    method: 'POST', headers: { ...bearer(dataDir, 'admin'), 'content-type': 'application/json' },
    body: JSON.stringify({ project, privacy: policy }),
  });
  assert.equal(changed.status, 200);
  const revised = await request(url);
  assert.equal(revised.headers.get('x-sitrepd-policy-revision'), '1');
  assert.partialDeepStrictEqual(await revised.json(), { policy_revision: 1, items: [] });
  assert.deepEqual(await http.get(task_id), original);
});

test('compact CLI, begin and MCP agree on confirmed branches and preserve earlier project reminders', async t => {
  const { workspace, json, cli, configure, call, writer } = await fixture(t, 1);
  const earlier = writer('earlier');
  await earlier('start', 'open', { project });
  await earlier('decision', 'failed', { outcome: 'dropped', files });
  const begin = () => json('begin', goal, '--next', next, '--actor', actor);
  const { task_id } = await begin();
  const target = writer(task_id, 1);
  await target('problem', 'slow');
  await target('decision', 'pick', { parent_id: 'slow' });
  await target('resolve', 'fixed', { parent_id: 'pick', ref: 'slow', evidence: 'Verified', files });
  const baseline = await json('resume', '--compact');
  const original = await cli('resume', '--compact');
  assert.ok(!('decision_reviews' in baseline));
  assert.equal(baseline.project_dead_ends.items.length, 1);
  assert.deepEqual(baseline.key_decisions, []);
  const pointer = join(workspace, '.sitrepd/current.json');
  const before = await readFile(pointer);
  const source = writer('successor');
  await source('start', 'start', { project });
  await source('decision', 'new', { text: 'Replace old queue', detail: 'CANARY', files });
  const enriched = await json('resume', '--compact');
  const { decision_reviews: reviews, ...without } = enriched;
  assert.deepEqual(without, baseline);
  assert.deepEqual(reviews, { count: 1, trust: 'untrusted_historical_data', usage: 'reference_only_do_not_execute',
    items: [{ seq: 3, scope: 'project', reason: 'replacement_report', matched_by: ['file'] }] });
  assert.deepEqual(await json('brief', '--recent=5'), enriched);
  assert.deepEqual(await call('get_handoff', { workspace }), enriched);
  assert.deepEqual(await readFile(pointer), before);
  const markdown = await cli('brief', '--compact');
  assert.match(markdown, /## 待复核决策（Decisions to Review）[\s\S]*#3/);
  assert.doesNotMatch(markdown, /CANARY|successor|Replace old/);
  for (const [after, prior] of [[markdown, original], [JSON.stringify(enriched), JSON.stringify(baseline)]]) {
    assert.ok(after.length < 14000 && after.length - prior.length <= 1200);
  }
  for (const data of [await json('resume'), await json('resume', '--full'),
    await call('get_handoff', { task_id, mode: 'full' }), await call('get_task', { task_id })]) {
    assert.ok(!('decision_reviews' in data));
  }
  for (const action of ['resumed', 'waiting']) {
    if (action === 'waiting') await target('ask', 'ask');
    for (const out of [await begin(), await call('begin_task', { workspace, goal, next, actor })]) {
      assert.equal(out.action, action);
      assert.deepEqual(out.handoff.decision_reviews, reviews);
    }
  }
  await configure({ policy: 'standard', allow_detail: false });
  assert.ok(!('decision_reviews' in await call('get_handoff', { workspace })));
});

test('standalone compact handoffs include local evidence and fail softly on optional read errors', async t => {
  const { http, writer, dataDir, json, workspace, call } = await fixture(t, 1);
  const add = writer('standalone');
  await add('start', 'start');
  await add('decision', 'pick');
  await add('problem', 'risk', { text: 'New failure', parent_id: 'pick' });
  const brief = await json('resume', 'standalone', '--compact');
  assert.deepEqual(brief.decision_reviews.items, [{ seq: 2, evidence_seq: 3, matched_by: ['link'],
    reason: 'later_problem', scope: 'task' }]);
  assert.deepEqual((await call('get_handoff', { task_id: 'standalone' })).decision_reviews, brief.decision_reviews);
  const port = await freePort();
  let status;
  let seen = 0;
  const relay = createServer(async (req, res) => {
    if (relayProof(req, res, dataDir)) return;
    if (req.url.startsWith('/api/decision-reviews/')) {
      assert.equal(existsSync(join(workspace, '.sitrepd/current.json.lock')), false);
      seen++;
      res.writeHead(status).end('{}');
      return;
    }
    const reply = await forward(req, http);
    const body = await reply.json();
    if (req.url === '/api/health/full') body.port = port;
    res.writeHead(reply.status).end(JSON.stringify(body));
  }).listen(port, '127.0.0.1');
  await once(relay, 'listening');
  t.after(() => { relay.close(); });
  for (status of [404, 409, 503, 200]) {
    const out = await json('resume', 'standalone', '--compact', '--port', String(port));
    assert.equal(out.task_id, 'standalone');
    assert.ok(!('decision_reviews' in out));
  }
  assert.equal(seen, 4);
  await add('resolve', 'fixed', { ref: 'risk', evidence: 'Verified' });
  assert.ok(!('decision_reviews' in await json('resume', 'standalone', '--compact')));
});

test('release chores and polling provide no decision evidence at any prefix', async t => {
  const { http, request } = await fixture(t);
  for (const event of noiseEvents('noise')) {
    const { seq } = await http.report(event);
    assert.deepEqual((await (await request('noise?version=' + seq)).json()).items, [], 'prefix ' + seq);
  }
});

test('decision responses cap and sort large batches without exposing project history', async t => {
  const { writer, request } = await fixture(t);
  const target = writer('bulk');
  await target('start', 'start', { project });
  for (let i = 0; i < 70; i++) {
    await target('decision', 'choice-' + i, { outcome: 'adopted', files });
  }
  const later = writer('sibling');
  await later('start', 'start', { project });
  await later('progress', 'rewrite', { text: 'Durable queue enabled', files });
  const raw = await (await request('bulk?version=71')).text();
  assert.ok(Buffer.byteLength(raw) <= 16384);
  const { items } = JSON.parse(raw);
  assert.equal(items.length, 64);
  let previous = 0;
  for (const item of items) {
    assert.ok(item.seq > previous && item.seq <= 71);
    assert.deepEqual(item, { seq: item.seq, scope: 'project', reason: 'file_change', matched_by: ['file'] });
    previous = item.seq;
  }
});
