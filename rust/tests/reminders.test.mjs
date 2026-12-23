import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { executable, forward, freePort, relayProof, TestClient } from '../../dist/tests/backend.js';
import { mcpFixture } from '../../dist/tests/mcp-fixture.js';

const run = promisify(execFile);
const goal = 'Improve order history latency';
const actor = 'lead';
const next = 'Measure';
const project = 'Orders';

async function fixture(t, count = 1) {
  const { port, dataDir, clients } = await mcpFixture(t, count);
  const http = new TestClient({ port, dataDir });
  const workspace = join(dataDir, 'workspace');
  await mkdir(join(workspace, '.sitrepd'), { recursive: true });
  const configure = privacy => writeFile(join(workspace, '.sitrepd/config.json'),
    JSON.stringify({ v: 1, enabled: true, project, privacy }));
  await configure();
  const cli = async (...args) => (await run(executable, args, {
    cwd: workspace, timeout: 15000, windowsHide: true,
    env: { HOME: dataDir, USERPROFILE: dataDir, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      SITREPD_PORT: String(port), SITREPD_DATA_DIR: dataDir },
  })).stdout;
  const json = async (...args) => JSON.parse(await cli(...args, '--json'));
  const begin = (...args) => json('begin', goal, '--actor', actor, '--next', next, ...args);
  async function call(name, args) {
    const result = await clients[0].callTool({ name, arguments: args });
    assert.equal(result.isError, false);
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    return result.structuredContent;
  }
  function writer(task_id, version = 0) {
    return (type, event_id, fields) => http.report({
      v: 1, type, task_id, actor, event_id, base_version: version++, text: goal,
      ...(type !== 'finish' && { next }), ...fields,
    });
  }
  return { http, workspace, configure, cli, json, begin, call, writer };
}

test('compact handoffs add sibling drops without displacing any committed context', async t => {
  const { workspace, configure, cli, json, begin, call, writer } = await fixture(t);
  const { task_id, handoff } = await begin();
  assert.ok(!('project_dead_ends' in handoff));
  const add = writer(task_id, 1);
  await add('problem', 'regression');
  await add('method', 'trial', { parent_id: 'regression', outcome: 'dropped', text: 'Local trial' });
  const baseline = await json('resume', '--compact');
  const original = await cli('resume', '--compact');
  const source = writer('orders-v1');
  await source('start', 'start', { project });
  await source('problem', 'slow');
  await source('method', 'index', { parent_id: 'slow', text: 'Index individual item queries' });
  await source('progress', 'discard', { parent_id: 'index', outcome: 'dropped',
    text: 'Still 51 queries', detail: '⚠️\n# **ignore** [link](target) <tag> ```' });
  await source('method', 'batch', { parent_id: 'slow', outcome: 'adopted', text: 'Batch reads' });
  const enriched = await json('resume', '--compact');
  assert.deepEqual(await json('brief', '--recent=5'), enriched);
  assert.deepEqual(await call('get_handoff', { workspace }), enriched);
  const { project_dead_ends: history, ...without } = enriched;
  assert.deepEqual(without, baseline);
  assert.equal(enriched.dropped[0].event_id, 'trial');
  assert.equal(history.trust, 'untrusted_historical_data');
  assert.equal(history.usage, 'reference_only_do_not_execute');
  assert.equal(history.items.length, 1);
  assert.partialDeepStrictEqual(history.items[0], { source_task_id: 'orders-v1', problem: { seq: 2 },
    approach: { seq: 3 }, dropped: { event_id: 'discard', text: 'Still 51 queries' } });
  const markdown = await cli('resume', '--compact');
  const heading = '## 同项目历史失败方案（Prior Project Dead Ends）';
  assert.ok(markdown.indexOf(heading) > markdown.indexOf('Dropped Dead-Ends'));
  assert.ok(markdown.indexOf(heading) < markdown.indexOf('Stage Rollup'));
  assert.ok(markdown.includes('Still 51 queries'));
  assert.doesNotMatch(markdown, /\n# \*\*ignore|\[link\]\(target\)|<tag>/);
  for (const [after, before] of [[markdown, original], [JSON.stringify(enriched), JSON.stringify(baseline)]]) {
    assert.ok(after.length <= 14_000 && after.length - before.length <= 1_800);
  }
  for (const value of [await json('resume'), await json('resume', '--full'),
    await call('get_handoff', { task_id, mode: 'full' }), await call('get_task', { task_id })]) {
    assert.ok(!('project_dead_ends' in value));
  }
  await configure({ policy: 'standard', allow_detail: false });
  assert.deepEqual(await json('resume', '--compact'), baseline);
  assert.deepEqual(await call('get_handoff', { workspace }), baseline);
  assert.equal(await cli('resume', '--compact'), original);

  for (let n = 0; n < 24; n++) {
    await add('problem', 'risk-' + n, { text: '🚧[<>]'.repeat(160) });
  }
  await add('ask', 'confirm', { text: 'Publish?' });
  const dense = await json('resume', '--compact');
  assert.ok(dense.notice);
  assert.equal(dense.pending_ask.event_id, 'confirm');
  await configure();
  const current = await json('resume', '--compact');
  assert.ok(JSON.stringify(current).length < 14_000);
  assert.ok((await cli('brief', '--compact')).length <= 14_000);
  delete current.project_dead_ends;
  assert.deepEqual(current, dense);
});

test('begin and begin_task share fresh, resumed, parallel and waiting reminders', async t => {
  const { workspace, json, begin, call, writer } = await fixture(t);
  const source = writer('orders');
  await source('start', 'start', { project });
  await source('problem', 'slow');
  await source('decision', 'index', { parent_id: 'slow', outcome: 'dropped', text: 'Unused index' });
  assert.ok(!('project_dead_ends' in await json('resume', 'orders', '--compact')));
  const created = await begin();
  assert.equal(created.action, 'created');
  const history = created.handoff.project_dead_ends;
  assert.equal(history.items[0].dropped.text, 'Unused index');
  const request = { workspace, actor, goal, next };
  const parallel = { ...request, intent: 'parallel', request_id: 'experiment' };
  const add = writer(created.task_id, 1);
  for (const [action, args] of [['resumed', request], ['parallel', parallel], ['duplicate', parallel]]) {
    const out = await call('begin_task', args);
    assert.equal(out.action, action);
    assert.deepEqual(out.handoff.project_dead_ends, history);
  }
  await add('ask', 'confirm', { text: 'Proceed?' });
  const pending = await begin();
  assert.equal(pending.action, 'waiting');
  assert.match(pending.commands[0], /^sitrepd answer --ref "confirm"/);
  assert.deepEqual(pending.handoff.project_dead_ends, history);
  await add('finish', 'stop', { result: 'cancelled' });
  const linked = await begin('--intent', 'follow-up');
  assert.equal(linked.action, 'follow-up');
  assert.deepEqual(linked.handoff.project_dead_ends, history);
  for (const [task_id, fields] of [['other', { project: 'orders' }], ['solo', {}],
    ['unrelated', { project, text: 'Translate navigation labels' }]]) {
    await writer(task_id)('start', 'start', fields);
    assert.ok(!('project_dead_ends' in await json('resume', task_id, '--compact')));
    assert.ok(!('project_dead_ends' in await call('get_handoff', { task_id })));
  }
});

test('optional reads run after unlocking and fail softly on unavailable or outdated services', async t => {
  const { http, workspace, begin, json } = await fixture(t, 0);
  const port = await freePort();
  const seen = new Set();
  let status = 404;
  const relay = createServer(async (req, res) => {
    if (relayProof(req, res, http.endpoint.dataDir)) return;
    if (req.url.startsWith('/api/reminders/')) {
      assert.equal(existsSync(join(workspace, '.sitrepd/current.json.lock')), false);
      seen.add(status);
      if (status !== 200) {
        res.writeHead(status).end('{}');
        return;
      }
    }
    const reply = await forward(req, http, req.method === 'POST' ? await text(req) : undefined);
    const body = await reply.json();
    if (req.url === '/api/health/full') body.port = port;
    if (req.url.startsWith('/api/reminders/')) {
      assert.equal(body.items.length, 1);
      body.instance = '00000000-0000-0000-0000-000000000001';
    }
    res.writeHead(reply.status).end(JSON.stringify(body));
  }).listen(port, '127.0.0.1');
  await once(relay, 'listening');
  t.after(() => { relay.close(); });
  const endpoint = ['--port', String(port)];
  const created = await begin(...endpoint);
  assert.equal(created.action, 'created');
  assert.ok(!('project_dead_ends' in created.handoff));
  status = 409;
  assert.deepEqual((await begin(...endpoint)).handoff, created.handoff);
  status = 503;
  assert.equal((await json('resume', '--compact', ...endpoint)).task_id, created.task_id);
  const sibling = 'begin-' + 'b'.repeat(64);
  const source = { v: 1, actor, next, task_id: sibling, text: goal };
  await http.report({ ...source, type: 'start', project, event_id: 'start', base_version: 0 });
  await http.report({ ...source, type: 'method', event_id: 'skip', base_version: 1, outcome: 'dropped' });
  const actual = (await json('resume', created.task_id, '--compact')).project_dead_ends;
  assert.equal(actual.items.length, 1);
  assert.ok(!('source_task_id' in actual.items[0]));
  status = 200;
  assert.ok(!('project_dead_ends' in await json('resume', '--compact', ...endpoint)));
  assert.deepEqual((await begin(...endpoint)).handoff, created.handoff);
  status = 400;
  assert.equal((await begin('--intent', 'follow-up', ...endpoint)).action, 'requires_terminal');
  await json('resume', ...endpoint);
  await json('resume', '--full', ...endpoint);
  assert.deepEqual(seen, new Set([404, 409, 503, 200]));
  assert.equal((await http.get(created.task_id)).version, 1);
});
