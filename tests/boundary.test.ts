import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { bearer, executable, forward, freePort, relayProof, TestClient } from './backend.js';
import { mcpFixture } from './mcp-fixture.js';

const receiptKeys = ['duplicate', 'event_id', 'seq', 'task_id', 'version'];
const actor = 'lead', goal = 'Ship the importer', next = 'Verify import';

async function fixture(t: TestContext) {
  const { port, dataDir, clients: [client] } = await mcpFixture(t, 1);
  const workspace = join(dataDir, 'workspace');
  await mkdir(workspace);
  const http = new TestClient({ port, dataDir });
  const env = { HOME: dataDir, USERPROFILE: dataDir, TMP: dataDir, TEMP: dataDir, TMPDIR: dataDir,
    SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, SITREPD_PORT: String(port), SITREPD_DATA_DIR: dataDir };
  const cli = (...args: string[]) => promisify(execFile)(executable, args,
    { cwd: workspace, env, windowsHide: true, timeout: 15_000 });
  const json = async (...args: string[]) => JSON.parse((await cli(...args, '--json')).stdout);
  const mcp = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, false, JSON.stringify(result.structuredContent));
    return result.structuredContent as Record<string, unknown>;
  };
  const full = await fetch(http.url + 'api/health/full', { headers: bearer(dataDir, 'read') }).then(r => r.json());
  const database_id = full.database_id;
  assert.match(database_id, /^[a-f0-9]{32}$/);
  const begin = (name = goal) => json('begin', name, '--actor', actor, '--next', next);
  const doctor = () => json('doctor');
  return { http, workspace, cli, json, mcp, database_id, full, begin, doctor };
}

test('only the outer begin and high-level update report a scale review at 50 events', async t => {
  const { http, workspace, cli, json, mcp, database_id, begin, doctor } = await fixture(t);
  await cli('enable', '--generic', '--project', 'Import');
  const created = await begin();
  const task_id = created.task_id;
  assert.equal(created.database_id, database_id);
  assert.ok(!('task_scale' in created));
  const progress = { type: 'progress', task_id, actor, text: 'Verified import', next };
  for (let i = 1; i < 48; i++) {
    await http.report({ ...progress, v: 1, base_version: i, event_id: 'check-' + i });
  }
  const before = await mcp('report_update', { ...progress, workspace });
  assert.equal(before.version, 49);
  assert.deepEqual(Object.keys(before).sort(), receiptKeys);
  assert.ok(!('task_scale' in await begin()));
  assert.equal((await doctor()).task_scale, null);
  const scale = { database_id, event_count: 50, stage_count: 1, threshold_reached: true,
    rollover_ready: true, blocked_by: [] };
  const after = await mcp('report_update', { ...progress, workspace });
  assert.deepEqual(after.task_scale, scale);
  const diagnostic = await doctor();
  assert.equal(diagnostic.service.database_id, database_id);
  assert.deepEqual(diagnostic.task_scale, scale);
  assert.deepEqual((await begin('Other goal')).task_scale, scale);

  const resume = async (command: string) => (await cli(command, task_id, '--compact', '--json',
    '--workspace', workspace, '--actor', actor)).stdout;
  const brief = await resume('resume');
  assert.doesNotMatch(brief, /task_scale|database_id/);
  assert.equal(await resume('brief'), brief);
  const handoff = await mcp('get_handoff', { workspace, task_id, actor });
  assert.deepEqual(handoff, JSON.parse(brief));
  for (const out of [await begin(), await mcp('begin_task', { workspace, goal, actor, next })]) {
    assert.equal(out.database_id, database_id);
    assert.deepEqual(out.task_scale, scale);
    assert.deepEqual(out.handoff, handoff);
  }
  assert.equal(await resume('resume'), brief);
  const raw = await mcp('report_event', { ...progress, v: 1, event_id: 'raw', base_version: 50 });
  assert.deepEqual(Object.keys(raw).sort(), receiptKeys);
  const report = (...args: string[]) => cli('progress', 'More checks', '--task', task_id, '--next', next, ...args);
  const plain = await report();
  assert.deepEqual(Object.keys(JSON.parse(plain.stdout)).sort(), receiptKeys);
  assert.equal(plain.stderr.trim().split(/\r?\n/).length, 1);
  for (const key of ['task_scale', 'event_count', 'stage_count', 'rollover_ready', 'blocked_by', database_id]) {
    assert.ok(plain.stderr.includes(key));
  }
  const quiet = await report('--json');
  assert.deepEqual(Object.keys(JSON.parse(quiet.stdout)).sort(), receiptKeys);
  assert.equal(quiet.stderr, '');
  assert.equal((await report('--subagent', 'tests', '--parent', 'raw')).stderr, '');
});

test('24 trunk stages trigger independently of branches, attachments and pending blockers', async t => {
  const { http, workspace, cli, mcp, database_id, begin, doctor } = await fixture(t);
  await cli('enable', '--generic');
  const { task_id } = await begin();
  const common = { task_id, actor, text: 'Stage check', next };
  let version = 1;
  async function add(type: string, extra = {}) {
    const receipt = await http.report({ ...common, v: 1, type, event_id: 'check-' + version,
      base_version: version, subtopic: 'Stage ' + version, ...extra });
    assert.deepEqual(Object.keys(receipt).sort(), receiptKeys);
    assert.equal(receipt.version, ++version);
  }
  while (version < 23) await add('progress');
  await add('progress', { subagent: 'tester' });
  await add('progress', { parent_id: 'check-1' });
  assert.equal((await http.get(task_id)).stage_count, 23);
  assert.equal((await doctor()).task_scale, null);
  await add('problem');
  assert.deepEqual((await doctor()).task_scale, { database_id, event_count: 26, stage_count: 24,
    threshold_reached: true, rollover_ready: false, blocked_by: ['open_problems', 'project_missing'] });
  await add('ask');
  const waiting = ['waiting_for_answer', 'open_problems', 'project_missing'];
  assert.deepEqual((await begin()).task_scale.blocked_by, waiting);
  const branch = await mcp('report_update', { ...common, workspace, type: 'progress', parent_id: 'check-25',
    subagent: 'tester', subtopic: 'Testing' });
  assert.partialDeepStrictEqual(branch, { task_scale: { blocked_by: waiting, stage_count: 25 } });
  await cli('finish', 'Cancelled', '--result', 'cancelled', '--json');
  assert.deepEqual((await doctor()).task_scale.blocked_by, ['task_ended', 'open_problems', 'project_missing']);
});

test('doctor groups only permitted project names in UTF-8 order and keeps privacy metadata unchanged', async t => {
  const { cli, http, full, json, doctor } = await fixture(t);
  assert.deepEqual((await doctor()).project_casing, { state: 'clear', groups: [] });
  const projects = ['å', 'Å', 'β', 'Β', 'app', 'App', 'app', 'İ', 'i\u0307', 'aB', 'ab',
    'Aaaa', 'AAAA', 'Solo', '/tmp/Withheld', '/tmp/withheld', 'Token:Canary', 'token:canary'];
  for (const [n, project] of projects.entries()) {
    await http.report({ v: 1, task_id: 't-' + n, event_id: 'first', type: 'start', actor, project,
      text: goal, next, base_version: 0 });
  }
  const report = await doctor();
  assert.deepEqual(report.security.privacy, full.privacy);
  assert.deepEqual(report.project_casing, { state: 'collision',
    groups: [['AAAA', 'Aaaa'], ['App', 'app'], ['aB', 'ab'], ['i\u0307', 'İ'], ['Å', 'å'], ['Β', 'β']] });
  assert.doesNotMatch(JSON.stringify(report), /withheld|canary/i);
  assert.match(report.diagnostics.join(' '), /case-sensitive/);
  assert.match((await cli('doctor')).stdout, /project_casing .*collision/);
  assert.ok(!('project_casing' in await json('status')));
  assert.deepEqual(Object.keys(await json('doctor', '--recall-only')).sort(),
    ['mcp_env_opt_in', 'server_enabled', 'sources_configured', 'state']);
  const offline = await json('doctor', '--port', String(await freePort()));
  assert.deepEqual(offline.project_casing, { state: 'unavailable', groups: [] });
  assert.equal(offline.task_scale, null);
});

test('diagnostics reuse the index in doctor and read only the updated task for CLI advice', async t => {
  const { http, cli, json, workspace } = await fixture(t);
  const { dataDir } = http.endpoint;
  const port = await freePort();
  const requests: string[] = [];
  let sendRevision = true;
  const relay = createServer(async (req, res) => {
    if (relayProof(req, res, dataDir)) return;
    requests.push(req.url!);
    let body = '';
    for await (const chunk of req) body += chunk;
    const reply = await forward(req, http, body || undefined);
    const data = await reply.json();
    if (req.url === '/api/health/full') data.port = port;
    const revision = reply.headers.get('x-sitrepd-policy-revision');
    if (revision && sendRevision) res.setHeader('x-sitrepd-policy-revision', revision);
    res.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
  }).listen(port, '127.0.0.1');
  await once(relay, 'listening');
  t.after(() => new Promise<void>(resolve => relay.close(() => resolve())));
  const endpoint = ['--port', String(port)];
  const task_id = 'import-checks';
  for (let n = 0; n < 23; n++) {
    await http.report({ v: 1, actor, text: goal, next, task_id, subtopic: 'Check ' + n,
      event_id: 'report-' + n, base_version: n, type: n ? 'progress' : 'start' });
  }
  await cli('use', task_id, ...endpoint);
  requests.length = 0;
  const result = await cli('progress', 'Review', '--subtopic', 'Review', '--next', next, ...endpoint);
  assert.match(result.stderr, /task_scale/);
  assert.ok(!requests.includes('/api/tasks'));
  const reads = requests.filter(path => path.startsWith('/api/tasks/'));
  assert.equal(reads.length, 2);
  assert.ok(reads.every(path => path === '/api/tasks/' + task_id + '?after_seq=' + Number.MAX_SAFE_INTEGER));
  requests.length = 0;
  assert.equal((await json('doctor', ...endpoint)).task_scale.stage_count, 24);
  assert.deepEqual(requests, ['/api/health/full', '/api/tasks', '/api/health/full',
    '/api/decision-reviews/import-checks?version=24']);
  requests.length = 0;
  await json('doctor', '--recall-only', ...endpoint);
  assert.deepEqual(requests, ['/api/health/full']);
  requests.length = 0;
  const resumed = await json('begin', goal, '--actor', actor, '--next', next, ...endpoint);
  assert.equal(resumed.task_scale.stage_count, 24);
  assert.ok(!requests.includes('/api/tasks'));
  const client = new Client({ name: 'scale', version: '1' });
  await client.connect(new StdioClientTransport({
    command: executable, args: ['mcp'], cwd: workspace,
    env: { HOME: dataDir, USERPROFILE: dataDir, SITREPD_PORT: String(port), SITREPD_DATA_DIR: dataDir },
  }));
  try {
    for (const call of [
      { name: 'begin_task', arguments: { actor, goal, next, workspace } },
      { name: 'report_update', arguments: { type: 'progress', actor, text: 'Verified', next, task_id, workspace } },
    ]) {
      requests.length = 0;
      const reply = await client.callTool(call);
      assert.equal(reply.isError, false, JSON.stringify(reply.structuredContent));
      assert.ok((reply.structuredContent as Record<string, unknown>).task_scale);
      assert.ok(requests.some(path => path.startsWith('/api/tasks/' + task_id)));
      assert.ok(!requests.includes('/api/tasks'));
    }
  } finally { await client.close(); }
  sendRevision = false;
  assert.deepEqual((await json('doctor', ...endpoint)).project_casing, { state: 'unavailable', groups: [] });
});
