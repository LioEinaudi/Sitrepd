import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { StoredEvent } from '../src/protocol.js';
import { buildTree } from '../web/tree.js';
import { elapsedLabel, preciseStamp, branchDuration, stamp } from '../web/timing.js';

test('本地日期跨年补全且按分钟截断，详情底栏精确到秒', () => {
  // Construct in local time so the same assertions work on any test host.
  const before = new Date(2026, 11, 31, 23, 59, 59, 999).toISOString();
  const after = new Date(2027, 0, 1, 0, 2, 3, 4).toISOString();
  assert.equal(stamp(before, false), '12/31 23:59');
  assert.equal(stamp(before, true), '2026/12/31 23:59');
  assert.equal(stamp(after, true), '2027/01/01 00:02');
  assert.equal(preciseStamp(after), '2027-01-01 00:02:03');
});

const origin = Date.UTC(2026, 11, 31, 23, 59, 59);
function event(seq: number, ms: number) {
  return {
    v: 1 as const, task_id: 'timing', actor: 'codex', text: '报告', next: '继续',
    seq, event_id: 'e' + seq, base_version: seq - 1, received_at: new Date(origin + ms).toISOString(),
  };
}
const first: StoredEvent[] = [
  { ...event(1, -2_000), type: 'start' },
  { ...event(2, 0), type: 'problem' },
];

test('排障徽章只计算已收到的进展，秒、分、小时分界使用完整时间差', () => {
  const initial = buildTree(first);
  assert.equal(branchDuration(initial.nodes.get('e2')!), undefined);
  assert.equal(elapsedLabel(initial.nodes.get('e1')!), undefined);
  for (const [ms, label] of [
    [-1, undefined], [0, '0s'], [7, '<1s'], [6_420, '6s'], [59_999, '59s'],
    [60_000, '1m'], [3_599_999, '59m'], [3_600_000, '1h 0m'], [5_040_999, '1h 24m'],
  ] as const) {
    const { nodes } = buildTree([...first, { ...event(3, ms), type: 'progress', parent_id: 'e2' }]);
    assert.equal(branchDuration(nodes.get('e2')!), label);
    assert.equal(branchDuration(nodes.get('e3')!), undefined);
    if (ms === 7) assert.equal(elapsedLabel(nodes.get('e3')!, nodes.get('e2')), '距上一步 +7ms');
  }
});

test('未闭环取分支内最新子尝试，闭环取修复时间；前后节点间隔沿提交顺序', () => {
  const attempts: StoredEvent[] = [
    ...first,
    { ...event(3, 8_000), type: 'progress', parent_id: 'e2' },
    { ...event(4, 138_000), type: 'decision', parent_id: 'e3', session: 's2' },
    { ...event(5, 450_000), type: 'progress' },
  ];
  const { nodes } = buildTree(attempts);
  assert.equal(elapsedLabel(nodes.get('e4')!, nodes.get('e3')), '距上一步 +2m 10s');
  assert.equal(branchDuration(nodes.get('e2')!), '2m');
  const resolved = buildTree([
    ...attempts,
    { ...event(6, 860_000), type: 'resolve', ref: 'e2', evidence: '通过', parent_id: 'e5' },
    { ...event(7, 980_000), type: 'progress', parent_id: 'e3' },
  ]);
  const problem = resolved.nodes.get('e2')!;
  assert.equal(branchDuration(problem), '14m');
  assert.equal(elapsedLabel(problem, resolved.nodes.get('e1')), '排障历时 14m 20s');
});

test('并行派发从主节点计时至其最后一条子报告，不延长到汇总节点', () => {
  const { nodes } = buildTree([
    first[0],
    { ...event(2, 0), type: 'decision' },
    { ...event(3, 4_000), type: 'decision', parent_id: 'e2' },
    { ...event(4, 9_000), type: 'progress', parent_id: 'e3', outcome: 'adopted' },
    { ...event(5, 12_000), type: 'progress', parent_id: 'e2', outcome: 'dropped' },
    { ...event(6, 100_000), type: 'progress' },
  ]);
  assert.equal(elapsedLabel(nodes.get('e2')!), '分支历时 12s');
  assert.equal(branchDuration(nodes.get('e3')!), undefined);
});
