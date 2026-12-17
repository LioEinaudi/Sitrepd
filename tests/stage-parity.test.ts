import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildTree } from '../web/tree.js';
import type { ReportEvent } from '../web/types.js';
import { startService, TestClient } from './backend.js';

// Check every prefix. A later resolve can change inferred links, but must
// never remove a stage already counted by the incremental SQLite snapshot.
function checkStages(task_id: string, names: string[], steps: [number, Partial<ReportEvent>][]) {
  test('HTTP 快照与画布逐条分段一致 · ' + task_id, async t => {
    const dataDir = await mkdtemp(join(tmpdir(), 'sitrepd-stages-'));
    const service = await startService({ dataDir });
    t.after(async () => {
      await service.close();
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
    });
    const client = new TestClient({ port: service.port, dataDir });
    for (const [i, [count, step]] of steps.entries()) {
      const event_id = 'e' + (i + 1);
      await client.report({
        v: 1, task_id, event_id, actor: 'lead', base_version: i, text: event_id,
        ...(step.type === 'finish' ? {} : { next: '继续' }), ...step,
      });
      const task = await client.get(task_id);
      const { segments } = buildTree(task.events);
      assert.deepEqual(segments.map(s => s.name), names.slice(0, count), event_id);
      assert.equal(task.stage_count, segments.length, event_id);
      assert.equal((await client.list())[0].stage_count, count, event_id);
    }
  });
}

checkStages('default', ['默认阶段', '阶段二', '默认阶段'], [
  [1, { type: 'start' }],
  [1, { type: 'progress', subtopic: '默认阶段' }],
  [1, { type: 'progress' }],
  [2, { type: 'progress', subtopic: '阶段二' }],
  [3, { type: 'progress' }],
  [3, { type: 'progress', subtopic: '默认阶段' }],
]);

checkStages('legacy', ['s1', 's2'], [
  [1, { type: 'start', session: 's1' }],
  [1, { type: 'problem', session: 's1' }],
  [2, { type: 'decision', session: 's2' }],
  [2, { type: 'resolve', ref: 'e2', evidence: '已修复' }],
]);

checkStages('interleaved', ['A', 'B', '默认阶段', 'C'], [
  [1, { type: 'start', subtopic: 'A', session: 's1' }],
  [1, { type: 'progress', subagent: 'qa', session: 'branch' }],
  [2, { type: 'progress', session: 'B' }],
  [2, { type: 'problem', parent_id: 'e1', subagent: 'qa', subtopic: 'A' }],
  [3, { type: 'decision' }],
  [3, { type: 'resolve', parent_id: 'e3', ref: 'e4', evidence: '已修复', session: 'B' }],
  [3, { type: 'ask', parent_id: 'e2', subtopic: '确认' }],
  [3, { type: 'answer', ref: 'e7', session: 's3' }],
  [4, { type: 'ask', subtopic: 'C' }],
  [4, { type: 'answer', parent_id: 'e1', ref: 'e9', session: 's4' }],
  [4, { type: 'finish', parent_id: 'e3', result: 'done', evidence: '已验证' }],
]);
