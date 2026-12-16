import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import type { IncomingMessage } from 'node:http';
import { test } from 'node:test';
import { mcpFixture, readTask } from './mcp-fixture.js';

test('two MCP clients, ten concurrent tasks with 100 consecutive reports each', async (t) => {
  const { clients, port } = await mcpFixture(t);

  // Count only requests reaching this test service. No bodies, headers or credentials.
  const requests = channel('http.server.request.start');
  let posts = 0;
  function countPost(message: unknown) {
    const { request } = message as { request: IncomingMessage };
    if (request.socket.localPort === port && request.method === 'POST' && request.url === '/api/events') {
      posts++;
    }
  }
  requests.subscribe(countPost);
  t.after(() => { requests.unsubscribe(countPost); });

  let sent = 0;
  let confirmed = 0;
  const tasks = Array.from({ length: 10 }, (_, i) => 'load-' + i);
  const started = performance.now();
  const runs = await Promise.allSettled(tasks.map(async (task_id, index) => {
    const client = clients[index % clients.length];
    for (let seq = 1; seq <= 100; seq++) {
      // Reuse the event IDs across tasks to catch accidental global deduplication.
      const event_id = 'e' + seq;
      const event = {
        v: 1, task_id, event_id, base_version: seq - 1, actor: 'test', text: task_id + '/' + seq,
        ...(seq === 100
          ? { type: 'finish', result: 'done', evidence: '模拟数据' }
          : { type: seq === 1 ? 'start' : 'progress', next: '提交下一条模拟简报' }),
      };
      sent++;
      const result = await client.callTool({ name: 'report_event', arguments: event });
      assert.deepEqual(result.structuredContent, { task_id, event_id, seq, version: seq, duplicate: false });
      confirmed++;
    }
  }));
  const elapsed = Math.round(performance.now() - started);
  const retries = posts >= sent && sent === confirmed ? posts - sent : '未能计数';
  const transport = process.env.SITREPD_TEST_RUST ? '独立服务进程' : `服务收到 ${posts} 次 POST，额外请求 ${retries}`;
  t.diagnostic(`MCP 写入 ${elapsed} ms，成功 ${confirmed}，失败 ${sent - confirmed}，${transport}`);
  for (const run of runs) if (run.status === 'rejected') throw run.reason;
  assert.equal(confirmed, 1000);

  await Promise.all(tasks.map(async (task_id, index) => {
    const reader = clients[(index + 1) % clients.length];
    const state = await readTask(reader, task_id);
    assert.equal(state.version, 100);
    assert.equal(state.status, 'done');
    assert.equal(state.events.length, 100);
    state.events.forEach((event, i) => {
      assert.equal(event.task_id, task_id);
      assert.equal(event.seq, i + 1);
      assert.equal(event.event_id, 'e' + (i + 1));
      assert.equal(event.text, task_id + '/' + (i + 1));
    });
  }));
});
