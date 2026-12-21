import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { text } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { executable, freePort, getHealth, scopes, stopDaemon, TestClient, forward, relayProof } from './backend.js';
import { mcpFixture } from './mcp-fixture.js';

async function adapter(t: TestContext, { port, dataDir }: TestClient['endpoint'], auto: 'off' | 'flag' | 'env' = 'off') {
  assert.notEqual(port, 4317);
  const client = new Client({ name: 'safety', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: executable, cwd: tmpdir(),
    args: ['mcp', '--port', String(port), '--data-dir', dataDir, ...(auto === 'flag' ? ['--auto-start'] : [])],
    env: { HOME: dataDir, USERPROFILE: dataDir, SITREPD_TASK: 'ambient', SITREPD_AUTO_START: auto === 'env' ? '1' : '0' },
  }));
  return async (name: string, args: Record<string, unknown>, code?: string, knownId?: string) => {
    const result = await client.callTool({ name, arguments: args });
    const output = JSON.stringify(result);
    assert.ok(!/[a-f0-9]{64}/i.test(knownId ? output.replaceAll(knownId, '') : output), 'MCP response exposed a credential');
    const body = result.structuredContent as Record<string, unknown>;
    assert.ok(body);
    assert.equal(result.isError, !!code, name);
    if (code) assert.partialDeepStrictEqual(body, { error: { code } });
    return body;
  };
}

const update = { actor: 'lead', type: 'progress', text: 'Checked links', next: 'Inspect redirects' };

test('high-level MCP tools require explicit targets and only opted-in writes start the bound service', async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'sitrepd-mcp-safety-')));
  const workspace = join(home, 'repo');
  const endpoint = { port: await freePort(), dataDir: join(home, 'data') };
  const http = new TestClient(endpoint);
  t.after(async () => {
    if (await getHealth(endpoint)) await stopDaemon(endpoint);
    rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  });
  mkdirSync(workspace);
  const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
  const opts = { cwd: workspace, windowsHide: true, timeout: 15000, env };
  execFileSync('git', ['init', '-q'], opts);
  execFileSync(executable, ['enable', '--port', String(endpoint.port), '--data-dir', endpoint.dataDir], opts);
  const begin = { workspace, actor: 'lead', goal: 'Check links', next: 'Read index' };
  const off = await adapter(t, endpoint);
  const call = await adapter(t, endpoint, 'flag');
  await off('begin_task', begin, 'SERVICE_OFFLINE');
  await off('report_update', { ...update, task_id: 'ambient' }, 'SERVICE_OFFLINE');
  await call('get_handoff', { task_id: 'ambient' }, 'SERVICE_OFFLINE');
  for (const task_id of ['..', 42, null]) {
    const write = await call('report_update', { ...update, task_id }, 'INVALID_EVENT');
    const read = await call('get_handoff', { task_id }, 'INVALID_QUERY');
    for (const result of [write, read]) assert.partialDeepStrictEqual(result.error, { status: 400 });
  }
  await call('begin_task', { ...begin, data_dir: home }, 'INVALID_EVENT');
  await call('report_update', { ...update, task_id: 'ambient', token: 'override' }, 'INVALID_EVENT');
  assert.equal(await getHealth(endpoint), null);
  for (const scope of scopes) assert.ok(!existsSync(join(endpoint.dataDir, scope + '.token')));
  const { task_id, action } = await call('begin_task', begin);
  assert.equal(action, 'created');
  assert.ok(typeof task_id === 'string' && task_id !== 'ambient');
  assert.ok(await getHealth(endpoint));
  await http.report({ v: 1, task_id: 'ambient', event_id: 'first', base_version: 0, ...update, type: 'start' });
  await call('get_handoff', {}, 'INVALID_QUERY');
  await call('report_update', update, 'INVALID_EVENT');
  await call('get_handoff', { task_id, port: endpoint.port }, 'INVALID_QUERY');
  assert.equal((await call('report_update', { workspace, ...update })).task_id, task_id);

  const alias = join(home, 'alias');
  symlinkSync(workspace, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const other = await adapter(t, { ...endpoint, dataDir: join(home, 'other') });
  for (const [name, args] of [['begin_task', begin], ['report_update', update], ['get_handoff', {}]] as const) {
    for (const path of ['', workspace + sep + '..' + sep + 'repo', join(alias, '.sitrepd'), join(home, 'missing')]) {
      await call(name, { ...args, workspace: path }, 'INVALID_WORKSPACE');
    }
    const denied = await other(name, { ...args, workspace }, 'ENDPOINT_MISMATCH');
    if (name === 'begin_task') assert.equal(denied.action, 'endpoint_mismatch');
  }
  assert.equal((await http.get('ambient')).version, 1);
  assert.equal((await http.get(task_id)).version, 2);

  await stopDaemon(endpoint);
  const viaEnv = await adapter(t, endpoint, 'env');
  await viaEnv('get_handoff', { workspace }, 'SERVICE_OFFLINE');
  assert.equal(await getHealth(endpoint), null);
  assert.partialDeepStrictEqual(await viaEnv('report_update', { workspace, ...update }), { task_id, version: 3 });
});

test('report_update keeps one ID across two rebases and refuses an unverified service', async t => {
  const backend = new TestClient(await mcpFixture(t, 0));
  const { dataDir } = backend.endpoint;
  const task_id = 'rebased';
  const peer = { ...update, v: 1, actor: 'peer', task_id };
  await backend.report({ ...peer, type: 'start', event_id: 'first', base_version: 0 });
  const writes: { event_id: string; base_version: number }[] = [];
  let mode: 'race' | 'mismatch' | 'lost' | 'echo' = 'race';
  let authenticatedWrites = 0;
  const port = await freePort();
  // This test relay injects a real competing write before every attempt except the third.
  // The native server decides conflicts and persists both peers' events.
  const relay = createServer(async (req, res) => {
    if (relayProof(req, res, dataDir)) return;
    if (req.method === 'POST' && req.headers.authorization) authenticatedWrites++;
    const body = req.method === 'POST' ? await text(req) : undefined;
    if (body) {
      if (mode === 'echo') {
        res.writeHead(400, { 'content-type': 'application/json' }).end(
          JSON.stringify({ error: { code: 'BAD_REQUEST', message: req.headers.authorization } }));
        return;
      }
      writes.push(JSON.parse(body));
      if (mode === 'race' && writes.length !== 3) {
        const state = await backend.get(task_id);
        await backend.report({ ...peer, event_id: 'race-' + writes.length, base_version: state.version });
      }
    }
    const reply = await forward(req, backend, body);
    const data = await reply.json();
    if (req.url === '/api/health/full') {
      data.port = port;
      if (mode === 'mismatch') data.data_dir = join(dataDir, 'other');
    }
    if (body && mode === 'lost') return res.destroy();
    res.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
  }).listen(port, '127.0.0.1');
  await once(relay, 'listening');
  t.after(() => new Promise<void>(resolve => relay.close(() => resolve())));
  const call = await adapter(t, { port, dataDir });
  const report = (code?: string) => call('report_update', { task_id, ...update }, code);
  const ack = await report();
  assert.partialDeepStrictEqual(ack, { seq: 4, version: 4, event_id: writes[0].event_id });
  await report('VERSION_CONFLICT');
  assert.deepEqual(writes.map(w => w.base_version), [1, 2, 3, 4, 5, 6]);
  const [first, second] = [writes[0].event_id, writes[3].event_id];
  assert.ok(first && second && first !== second);
  assert.deepEqual(writes.map(w => w.event_id), [first, first, first, second, second, second]);
  mode = 'mismatch';
  await report('SERVICE_UNAVAILABLE');
  assert.equal(authenticatedWrites, 6);
  assert.equal((await backend.get(task_id)).version, 7);

  // Drop only the acknowledgements. Transport retries must preserve the committed body.
  mode = 'lost';
  const lost = await report('DELIVERY_UNCONFIRMED');
  assert.partialDeepStrictEqual(lost.error, { task_id, event_id: writes[6].event_id, base_version: 7 });
  assert.deepEqual(writes.slice(6), [writes[6], writes[6], writes[6]]);
  assert.equal((await backend.get(task_id)).version, 8);
  const stable = 'begin-' + 'a'.repeat(64);
  await backend.report({ ...peer, task_id: stable, type: 'start', event_id: 'first', base_version: 0 });
  const retry = await call('report_update', {
    ...update, task_id: stable, base_version: 1, subtopic: 'Verification',
  }, 'DELIVERY_UNCONFIRMED', stable);
  assert.partialDeepStrictEqual(retry.error, { status: 503, task_id: stable, event_id: writes[9].event_id, base_version: 1 });
  assert.equal((await backend.get(stable)).version, 2);
  mode = 'echo';
  await report('INVALID_RESPONSE');
});
