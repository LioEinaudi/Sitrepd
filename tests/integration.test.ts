import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { ReportEvent } from '../web/types.js';
import { mcpFixture, readTask } from './mcp-fixture.js';

const sample: ReportEvent[] = readFileSync('demo/fusion.ndjson', 'utf8').trim().split(/\r?\n/)
  .map((line) => JSON.parse(line));

function report(client: Client, event: ReportEvent) {
  return client.callTool({ name: 'report_event', arguments: event });
}

test('MCP 逐条回放 15 条自主简报，服务重启、并行路径与终态重试保留原始关联', async (t) => {
  const { clients: [client], restart } = await mcpFixture(t, 1);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ['begin_task', 'get_handoff', 'get_task', 'report_event', 'report_update']);
  assert.deepEqual(sample.map(event => event.type), [
    'start', 'progress', 'problem', 'decision', 'progress', 'decision', 'resolve',
    'decision', 'decision', 'progress', 'decision', 'progress', 'decision', 'progress', 'finish',
  ]);
  const { task_id } = sample[0];
  const parents = new Map([
    [4, 'e03'], [5, 'e04'], [6, 'e03'], [7, 'e06'],
    [9, 'e08'], [10, 'e09'], [11, 'e08'], [12, 'e11'], [13, 'e08'], [14, 'e13'],
  ]);
  const agents = ['链接检查', '图片核验', '搜索测试'];
  const outcomes = new Map([[5, 'dropped'], [7, 'adopted'], [10, 'adopted'], [12, 'adopted'], [14, 'dropped']]);

  for (const [index, event] of sample.entries()) {
    const seq = index + 1;
    assert.equal(event.event_id, 'e' + String(seq).padStart(2, '0'));
    assert.equal(event.base_version, index);
    assert.equal(event.subtopic, seq <= 2 ? '迁移准备' : seq <= 7 ? '修复失效链接' : '并行验收与发布');
    assert.equal('parent_id' in event ? event.parent_id : undefined, parents.get(seq));
    const agent = seq >= 9 && seq <= 14 ? agents[Math.floor((seq - 9) / 2)] : undefined;
    assert.equal('subagent' in event ? event.subagent : undefined, agent);
    assert.equal('outcome' in event ? event.outcome : undefined, outcomes.get(seq));
    if (seq === 7) assert.partialDeepStrictEqual(event, { type: 'resolve', ref: 'e03' });
    const ack = await report(client, event);
    assert.equal(ack.isError, false);
    assert.deepEqual(ack.structuredContent,
      { task_id, event_id: event.event_id, seq, version: seq, duplicate: false });
    const state = await readTask(client, task_id);
    assert.equal(state.version, seq);
    assert.equal(state.goal, sample[0].text);
    assert.equal(state.status, seq === 15 ? 'done' : 'running');
    const main = agent ? sample[7] : event;
    assert.equal(state.next, main.type === 'finish' ? null : main.next);
    assert.equal(state.actor, main.actor);
    if (agent && event.type !== 'finish') {
      assert.partialDeepStrictEqual(state.subagent_states?.[agent], {
        seq, event_id: event.event_id, actor: event.actor, next: event.next,
      });
    }
    const open = seq >= 3 && seq <= 6 ? [state.events[2]] : [];
    assert.deepEqual(state.open_problems, open);
    assert.equal(state.pending_ask, null);
    assert.deepEqual(state.last_event, state.events[index]);
    assert.deepEqual(state.events.map(({ seq: n, received_at, ...raw }, i) => {
      assert.equal(n, i + 1);
      assert.equal(new Date(received_at).toISOString(), received_at);
      return raw;
    }), sample.slice(0, seq));

    if (seq === 5) {
      const attempt = sample[3];
      assert.equal(attempt.type, 'decision');
      const retry = await report(client, attempt);
      assert.deepEqual(retry.structuredContent, { task_id, event_id: 'e04', seq: 4, version: 5, duplicate: true });
      for (const change of [{ text: '同 ID 改动内容' }, { session: 's2' }, { parent_id: 'e02' }, { subtopic: '迁移准备' }]) {
        const changed = await report(client, { ...attempt, ...change });
        assert.equal(changed.isError, true);
        assert.partialDeepStrictEqual(changed.structuredContent, { error: { code: 'EVENT_ID_CONFLICT' } });
      }
      assert.deepEqual(await readTask(client, task_id), state);
      await restart(async () => {
        const offline = await report(client, sample[5]);
        assert.equal(offline.isError, true);
        assert.partialDeepStrictEqual(offline.structuredContent, { error: { code: 'DELIVERY_UNCONFIRMED' } });
      });
      assert.deepEqual(await readTask(client, task_id), state);
    }
    if (seq === 8) {
      const resume = await readTask(client, task_id, 6);
      assert.deepEqual(resume.events, state.events.slice(6));
      assert.deepEqual(resume.open_problems, []);
      assert.equal(resume.version, sample[8].base_version);
      assert.equal(resume.next, state.next);
    }
    if (seq === 10) {
      assert.equal(event.type, 'progress');
      for (const change of [{ outcome: 'dropped' } as const, { subagent: '搜索测试' }]) {
        const changed = await report(client, { ...event, ...change });
        assert.equal(changed.isError, true);
        assert.partialDeepStrictEqual(changed.structuredContent, { error: { code: 'EVENT_ID_CONFLICT' } });
      }
      assert.deepEqual(await readTask(client, task_id), state);
    }
    if (seq === 15) {
      assert.equal(state.last_event.type, 'finish');
      assert.equal(state.last_event.result, 'done');
      assert.match(state.last_event.evidence!, /240\/240.*862.*518.*50\/50/);
      const retry = await report(client, event);
      assert.deepEqual(retry.structuredContent, { task_id, event_id: 'e15', seq: 15, version: 15, duplicate: true });
      const late = await report(client, { ...sample[1], event_id: 'late', base_version: seq });
      assert.partialDeepStrictEqual(late.structuredContent, { error: { code: 'TASK_ENDED' } });
      assert.deepEqual(await readTask(client, task_id), state);
      assert.deepEqual((await readTask(client, task_id, 8)).events, state.events.slice(8));
    }
  }
});

test('两个 MCP 客户端并发提交，冲突后同步再写，同 ID 重试只记录一次', async (t) => {
  const { clients } = await mcpFixture(t);
  const task_id = 'concurrent-test';
  const start = await report(clients[0], { ...sample[0], task_id });
  assert.equal(start.isError, false);
  const events = ['left', 'right'].map((event_id) => ({
    ...sample[1], task_id, event_id, text: event_id, parent_id: 'e01',
  }));
  const results = await Promise.all(clients.map((client, i) => report(client, events[i])));
  const winner = results.findIndex((result) => result.isError === false);
  assert.notEqual(winner, -1);
  const loser = 1 - winner;
  assert.deepEqual(results[winner].structuredContent,
    { task_id, event_id: events[winner].event_id, seq: 2, version: 2, duplicate: false });
  assert.equal(results[loser].isError, true);
  assert.partialDeepStrictEqual(results[loser].structuredContent, { error: { code: 'VERSION_CONFLICT', version: 2 } });
  const synced = await readTask(clients[loser], task_id, 1);
  assert.equal(synced.version, 2);
  assert.deepEqual(synced.events.map((event) => event.event_id), [events[winner].event_id]);
  const retried = await report(clients[loser], { ...events[loser], base_version: synced.version });
  assert.deepEqual(retried.structuredContent,
    { task_id, event_id: events[loser].event_id, seq: 3, version: 3, duplicate: false });

  const same = { ...sample[1], task_id, event_id: 'same', base_version: 3 };
  const pair = await Promise.all(clients.map((client) => report(client, same)));
  for (const result of pair) assert.equal(result.isError, false);
  const receipts = pair.map((result) => result.structuredContent as { duplicate: boolean });
  assert.deepEqual(receipts.map((r) => r.duplicate).sort(), [false, true]);
  for (const receipt of receipts) {
    assert.deepEqual(receipt, { task_id, event_id: 'same', seq: 4, version: 4, duplicate: receipt.duplicate });
  }
  const state = await readTask(clients[0], task_id);
  assert.equal(state.version, 4);
  assert.deepEqual(state.events.map((event) => event.event_id),
    ['e01', events[winner].event_id, events[loser].event_id, 'same']);
  assert.deepEqual(state.events.slice(1, 3).map(e => 'parent_id' in e && e.parent_id), ['e01', 'e01']);
});
