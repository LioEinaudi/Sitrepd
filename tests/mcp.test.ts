import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { executable, startService, getHealth, stopDaemon, TestClient, forward, relayProof } from './backend.js';
import { mcpFixture, readTask } from './mcp-fixture.js';

const start = {
  v: 1, task_id: 'retry:01', event_id: 'first', actor: 'test', type: 'start',
  base_version: 0, text: '模拟回执丢失，只应落库一条', next: '读回版本',
};

test('Antigravity MCP example uses the default stdio command', async () => {
  const config = JSON.parse(await readFile('examples/agy/mcp_config.json', 'utf8'));
  assert.deepEqual(config, { mcpServers: { sitrepd: { command: 'sitrepd', args: ['mcp'] } } });
});

test('MCP only bootstraps on opted-in writes, including the first run without a token', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'sitrepd bootstrap-'));
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const addr = probe.address();
  assert.ok(addr && typeof addr !== 'string');
  const target = { port: addr.port, dataDir };
  await new Promise<void>(resolve => probe.close(() => resolve()));
  t.after(async () => {
    if (await getHealth(target)) await stopDaemon(target);
    await rm(dataDir, { recursive: true, force: true });
  });
  for (const option of ['off', 'flag', 'env']) {
    const client = new Client({ name: 'bootstrap-' + option, version: '1' });
    try {
      await client.connect(new StdioClientTransport({
        command: executable,
        args: ['mcp',
          '--port', String(addr.port), '--data-dir', dataDir, ...(option === 'flag' ? ['--auto-start'] : [])],
        env: { SITREPD_AUTO_START: option === 'env' ? '1' : '0' },
      }));
      const args = { ...start, task_id: 'bootstrap-' + option };
      assert.equal((await client.listTools()).tools.length, 5);
      assert.equal(await getHealth(target), null);
      const read = await client.callTool({ name: 'get_task', arguments: { task_id: args.task_id } });
      assert.equal(read.isError, true);
      assert.equal(await getHealth(target), null);
      const result = await client.callTool({ name: 'report_event', arguments: args });
      if (option === 'off') {
        assert.partialDeepStrictEqual(result.structuredContent, { error: { code: 'DELIVERY_UNCONFIRMED' } });
        assert.equal(await getHealth(target), null);
      } else {
        assert.partialDeepStrictEqual(result.structuredContent, { seq: 1, duplicate: false });
        assert.equal((await readTask(client, args.task_id)).version, 1);
        await stopDaemon(target);
      }
    } finally {
      await client.close();
    }
  }
});

test('MCP 工具发现与同任务挂载，失败不改版本，父节点不能替代关联引用', async t => {
  const { clients: [client] } = await mcpFixture(t, 1);
  const { tools } = await client.listTools();
  const schema = tools.find(tool => tool.name === 'report_event')!.inputSchema;
  assert.equal(schema.additionalProperties, false);
  for (const field of ['session', 'project', 'parent_task', 'parent_id', 'subtopic', 'subagent', 'outcome']) {
    assert.equal(schema.required?.includes(field), false);
    assert.partialDeepStrictEqual(schema.properties?.[field], { type: 'string' });
  }
  for (const field of ['project', 'subtopic', 'subagent']) {
    assert.partialDeepStrictEqual(schema.properties?.[field], { minLength: 1, maxLength: 64 });
  }
  assert.partialDeepStrictEqual(schema.properties?.outcome, { enum: ['adopted', 'dropped'] });
  assert.partialDeepStrictEqual(schema.properties?.detail, { type: 'string', maxLength: 4000 });
  assert.partialDeepStrictEqual(schema.properties?.files, { type: 'array', maxItems: 20, items: { maxLength: 256 } });
  const report = (event: Record<string, unknown>) => client.callTool({ name: 'report_event', arguments: event });
  async function deny(event: Record<string, unknown>, code: string) {
    const response = await report(event);
    assert.equal(response.isError, true);
    assert.partialDeepStrictEqual(response.structuredContent, { error: { code } });
  }

  await deny({ ...start, parent_id: 'first' }, 'INVALID_EVENT');
  await deny({ ...start, subtopic: ' ' }, 'INVALID_EVENT');
  await deny({ ...start, subagent: '翻译' }, 'INVALID_EVENT');
  await deny({ ...start, outcome: 'adopted' }, 'INVALID_EVENT');
  await deny({ ...start, session: 'invalid id' }, 'INVALID_EVENT');
  await deny({ ...start, detail: ' ' }, 'INVALID_EVENT');
  await deny({ ...start, files: ['x'.repeat(257)] }, 'INVALID_EVENT');
  const metadata = { project: '文档站', session: 's1', detail: '第一行\n第二行', files: ['docs/missing.md', '<em>text</em>'] };
  assert.equal((await report({ ...start, ...metadata })).isError, false);
  const branch = { ...start, task_id: 'other', event_id: 'remote', project: metadata.project, parent_task: start.task_id };
  await deny({ ...branch, parent_task: 'missing' }, 'INVALID_PARENT_TASK');
  await deny({ ...branch, project: 'other' }, 'INVALID_PARENT_TASK');
  assert.equal((await report(branch)).isError, false);
  assert.partialDeepStrictEqual(await readTask(client, 'other'), {
    project: metadata.project, parent_task: start.task_id, stage_count: 1, problem_counts: { open: 0, closed: 0 },
  });
  const child = { ...start, type: 'progress', base_version: 1, event_id: 'child', session: 's2', parent_id: 'first' };
  await deny({ ...child, parent_task: 'other' }, 'INVALID_EVENT');
  await deny({ ...child, project: metadata.project }, 'INVALID_EVENT');
  await deny({ ...child, parent_id: 'remote' }, 'INVALID_PARENT_ID');
  await deny({ ...child, parent_id: 'missing' }, 'INVALID_PARENT_ID');
  await deny({ ...child, subagent: ' ' }, 'INVALID_EVENT');
  await deny({ ...child, outcome: 'failed' }, 'INVALID_EVENT');
  await deny({ ...child, type: 'ask', outcome: 'adopted' }, 'INVALID_EVENT');
  await deny({ ...child, type: 'resolve', evidence: '复测' }, 'INVALID_EVENT');
  assert.equal((await report(child)).isError, false);
  await deny({ ...child, parent_id: 'remote' }, 'EVENT_ID_CONFLICT');
  await deny({ ...child, session: 's1' }, 'EVENT_ID_CONFLICT');
  const state = await readTask(client, start.task_id);
  assert.equal(state.version, 2);
  assert.equal(state.stage_count, 1);
  assert.equal(state.project, metadata.project);
  assert.partialDeepStrictEqual(state.events[0], metadata);
  assert.partialDeepStrictEqual(state.events[1], child);
  const main = { ...child, event_id: 'review', base_version: 2, subtopic: 'Review', actor: 'lead' };
  assert.equal((await report(main)).isError, false);
  const result = { ...child, event_id: 'result', base_version: 3, subagent: '__proto__', actor: 'worker', next: '复测' };
  assert.equal((await report(result)).isError, false);
  const snapshot = await readTask(client, start.task_id, 4);
  assert.partialDeepStrictEqual(snapshot, { actor: main.actor, next: main.next, subtopic: main.subtopic, events: [] });
  assert.ok(Object.hasOwn(snapshot.subagent_states!, '__proto__'));
  assert.partialDeepStrictEqual(snapshot.subagent_states!['__proto__'], {
    event_id: result.event_id, actor: result.actor, next: result.next, seq: 4,
  });
});

test('MCP 子代理不能结案、提问或回答，主任务和历史保持不变', async t => {
  const { clients: [client] } = await mcpFixture(t, 1);
  const tools = (await client.listTools()).tools;
  assert.match(tools.find(tool => tool.name === 'report_event')!.description!, /SUBAGENT_FORBIDDEN/);
  const report = (event: Record<string, unknown>) => client.callTool({ name: 'report_event', arguments: event });
  const reject = async (event: object) => {
    const before = await readTask(client, start.task_id);
    const result = await report({ ...event, subagent: 'worker' });
    assert.equal(result.isError, true);
    assert.partialDeepStrictEqual(result.structuredContent, { error: { status: 403, code: 'SUBAGENT_FORBIDDEN' } });
    assert.deepEqual(await readTask(client, start.task_id), before);
  };
  assert.equal((await report(start)).isError, false);
  const ask = { ...start, type: 'ask', event_id: 'check', base_version: 1 };
  await reject(ask);
  await reject({ ...ask, type: 'finish', result: 'cancelled', next: undefined });
  assert.equal((await report(ask)).isError, false);
  await reject({ ...start, type: 'answer', event_id: 'reply', base_version: 2, ref: ask.event_id });
  const branch = { ...start, type: 'problem', event_id: 'issue', base_version: 2, subagent: 'worker',
    actor: 'qa', text: '缺少附件', next: '重新导出' };
  assert.equal((await report(branch)).isError, false);
  const pending = await readTask(client, start.task_id, 2);
  assert.partialDeepStrictEqual(pending, {
    status: 'waiting', version: 3, pending_ask: ask, last_event: branch, open_problems: [branch],
  });
  const control = { ...ask, event_id: 'control', base_version: 3 };
  await reject(control);
  await reject({ ...control, type: 'answer', ref: ask.event_id });
  await reject({ ...control, type: 'finish', result: 'failed', next: undefined });
});

test('MCP 全量回放无任何扩展字段的旧版 v1 简报', async t => {
  const { clients: [client] } = await mcpFixture(t, 1);
  const legacy = (await readFile('tests/fixtures/legacy.ndjson', 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line));
  for (const event of legacy) {
    for (const key of ['session', 'parent_id', 'subtopic', 'subagent', 'outcome']) assert.ok(!(key in event));
    const ack = await client.callTool({ name: 'report_event', arguments: event });
    assert.equal(ack.isError, false);
    assert.partialDeepStrictEqual(ack.structuredContent, { seq: event.base_version + 1 });
    if (event.type === 'ask' || event.type === 'answer') {
      const state = await readTask(client, event.task_id, event.base_version);
      assert.deepEqual(state.events, [state.last_event]);
      assert.equal(state.status, event.type === 'ask' ? 'waiting' : 'running');
      assert.deepEqual(state.pending_ask, event.type === 'ask' ? state.last_event : null);
    }
  }
  const state = await readTask(client, legacy[0].task_id);
  assert.equal(state.status, 'done');
  assert.equal(state.version, 8);
  assert.deepEqual(state.events.map(({ seq, received_at, ...event }) => event), legacy);
});

// Keep the real SDK, adapter, service and database in the loop. Only the local
// relay changes responses, including a socket drop after a successful commit.
async function setup(t: TestContext, intercept: (
  attempt: number, res: ServerResponse, send: () => Promise<Response>,
) => Promise<void> | void) {
  const dataDir = await mkdtemp(join(tmpdir(), 'sitrepd-mcp-'));
  const service = await startService({ port: 0, dataDir });
  const backend = new TestClient({ dataDir, port: service.port });
  const writes: string[] = [];
  const relay = createServer(async (req, res) => {
    if (relayProof(req, res, dataDir)) return;
    if (req.method === 'GET') {
      const response = await forward(req, backend);
      const data = await response.json();
      if (req.url === '/api/health/full') data.port = req.socket.localPort;
      res.writeHead(response.status).end(JSON.stringify(data));
      return;
    }
    const body = await text(req);
    writes.push(body);
    await intercept(writes.length, res, () => forward(req, backend, body));
  });
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  const address = relay.address();
  assert.ok(address && typeof address !== 'string');
  const client = new Client({ name: 'retry-test', version: '1.0.0' });
  t.after(async () => {
    await client.close();
    relay.close();
    await once(relay, 'close');
    await service.close();
    await rm(dataDir, { recursive: true });
  });
  await client.connect(new StdioClientTransport({
    command: executable,
    args: ['mcp'],
    env: { SITREPD_PORT: String(address.port), SITREPD_DATA_DIR: dataDir },
  }));
  return {
    writes,
    report: (event = start) => client.callTool({ name: 'report_event', arguments: event }),
    get: (args: Record<string, unknown>) => client.callTool({ name: 'get_task', arguments: args }),
  };
}

test('MCP 提交成功后断开连接，原文重试只落一条，版本冲突不自动重发', async t => {
  const { writes, report, get } = await setup(t, async (n, res, send) => {
    const response = await send();
    const body = await response.text();
    if (n === 1) {
      assert.equal(response.status, 200);
      assert.equal(JSON.parse(body).duplicate, false);
      res.destroy();
    } else {
      res.writeHead(response.status).end(body);
    }
  });
  const ack = await report();
  assert.equal(ack.isError, false);
  assert.deepEqual(ack.structuredContent, {
    task_id: start.task_id, event_id: start.event_id, seq: 1, version: 1, duplicate: true,
  });
  assert.equal(writes.length, 2);
  assert.equal(writes[0], writes[1]);
  const conflict = await report({ ...start, type: 'progress', event_id: 'second' });
  assert.equal(conflict.isError, true);
  assert.match(JSON.stringify(conflict.structuredContent), /VERSION_CONFLICT/);
  assert.match(JSON.stringify(conflict.structuredContent), /"version":1/);
  assert.equal(writes.length, 3);
  const read = await get({ task_id: start.task_id });
  assert.equal((read.structuredContent as { events: unknown[] }).events.length, 1);
});

test('MCP 拒绝未知字段和版本，故障或无效回执三次后明确提示未送达', async t => {
  const { writes, report, get } = await setup(t, (n, res) => {
    if (n === 1) res.writeHead(503).end('{}');
    if (n === 2) res.end('incomplete response');
    if (n === 3) res.end(JSON.stringify({
      task_id: start.task_id, event_id: 'wrong', seq: 1, version: 1, duplicate: false,
    }));
  });
  const extra = { ...start, unexpected: true };
  assert.equal((await report(extra)).isError, true);
  const reserved = { ...start, ['__proto__']: 'unexpected' };
  assert.equal((await report(reserved)).isError, true);
  assert.equal((await report({ ...start, v: 2 })).isError, true);
  assert.equal((await get({ task_id: start.task_id, after_seq: -1 })).isError, true);
  assert.equal(writes.length, 0);
  const result = await report();
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.content), /未送达/);
  assert.equal(writes.length, 3);
  assert.equal(new Set(writes).size, 1);
});
