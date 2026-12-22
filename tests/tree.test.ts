import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { ReportEvent, StoredEvent } from '../web/types.js';
import { buildTree, isBranch, parallel } from '../web/tree.js';
import { projectTree } from '../web/projection.js';
import { interleaved } from './interleaved.js';

function fixture(path: string) {
  return readFileSync(path, 'utf8').trim().split(/\r?\n/).map((line, i) => ({
    ...(JSON.parse(line) as ReportEvent), seq: i + 1,
    received_at: new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
  }));
}

const sample = fixture('demo/fusion.ndjson');
const legacy = fixture('tests/fixtures/legacy.ndjson');
const ids = (nodes: { event: StoredEvent }[]) => nodes.map(node => node.event.event_id);

test('连续的常规更新满三条才合并，阶段、分支与结构化字段分别截断序列', () => {
  const update = legacy[1];
  assert.ok(update.type === 'progress');
  type Fields = Partial<Extract<StoredEvent, { type: 'progress' }>>;
  const runs = (...rows: Fields[]) => projectTree(buildTree([legacy[0], ...rows.map((row, i) => ({
    ...update, ...row, seq: i + 2, event_id: 'p' + (i + 2), base_version: i + 1,
  }))])).membership;
  for (const marker of [
    { subtopic: 'QA' }, { session: 'old' }, { actor: 'other' }, { subagent: 'qa' }, { parent_id: 'e01' },
    { outcome: 'adopted' }, { outcome: 'dropped' }, { detail: 'Verified' }, { files: ['README.md'] }, { files: [] },
  ] satisfies Fields[]) {
    assert.equal(runs({}, {}, marker, {}, {}).size, 0, JSON.stringify(marker));
  }
  const stage = { session: 'old' };
  const clusters = runs({}, {}, {}, stage, stage, stage, {}, {});
  assert.deepEqual([...clusters.values()].map(c => c.id), ['@d:p2', '@d:p2', '@d:p2', '@d:p5', '@d:p5', '@d:p5']);
  assert.equal(clusters.get('p2'), clusters.get('p4'));
  const { members, ...group } = clusters.get('p5')!;
  assert.deepEqual(ids(members), ['p5', 'p6', 'p7']);
  assert.deepEqual(group, { id: '@d:p5', firstSeq: 5, lastSeq: 7, latestTitle: update.text, count: 3, unread: 3, hasDecision: false, expanded: false });
});

test('不同成果各自保留，连续轮询按原文预览最新一条并沿用展开状态', () => {
  const titles = ['完成 Pattern Rewrite', '通过 50 项正确性测试', '测得 1.8× 加速',
    'Waiting for CI 1', 'waiting  for CI 2', 'Waiting for CI 12', 'Waiting for CI 13', 'CI passed'];
  const history = (count: number) => buildTree(titles.slice(0, count).map((text, i) => ({
    ...legacy[1], text, event_id: 'p' + i, seq: i + 1, base_version: i,
  })), 4);
  assert.equal(projectTree(history(3)).membership.size, 0);
  const clusters = projectTree(history(6)).membership;
  assert.deepEqual([...clusters.keys()], ['p3', 'p4', 'p5']);
  const { members, ...group } = clusters.get('p3')!;
  assert.deepEqual(ids(members), ['p3', 'p4', 'p5']);
  assert.deepEqual(group, { id: '@d:p3', firstSeq: 4, lastSeq: 6, latestTitle: titles[5], count: 3, unread: 2, hasDecision: false, expanded: false });
  const expandedCapsuleIds = new Set([group.id]);
  const updated = projectTree(history(8), { expandedCapsuleIds }).membership;
  const { members: longer, ...extended } = updated.get('p6')!;
  assert.deepEqual(ids(longer), ['p3', 'p4', 'p5', 'p6']);
  assert.deepEqual(extended, { ...group, latestTitle: titles[6], lastSeq: 7, count: 4, unread: 3, expanded: true });
  assert.ok(!updated.has('p7'));
  expandedCapsuleIds.delete(group.id);
  assert.equal(projectTree(history(8), { expandedCapsuleIds }).membership.get('p6')?.expanded, false);
});

test('阶段按主干分段，分叉按直接子节点计数，未读沿祖先汇总', () => {
  const { segments, nodes } = buildTree(sample, 5);
  assert.deepEqual(segments.map(s => [s.name, s.nodes.length]), [['迁移准备', 2], ['修复失效链接', 5], ['并行验收与发布', 8]]);
  assert.equal(segments[1].start, sample[2].received_at);
  assert.equal(segments[1].end, sample[6].received_at);
  const roots = segments.flatMap(s => s.roots);
  assert.deepEqual(ids(roots), ['e01', 'e02', 'e03', 'e08', 'e15']);
  assert.equal(roots.reduce((n, root) => n + root.size, 0), sample.length);
  const first = nodes.get('e03')!;
  const second = nodes.get('e08')!;
  assert.deepEqual(ids(first.children), ['e04', 'e06']);
  assert.deepEqual(ids(second.children), ['e09', 'e11', 'e13']);
  assert.equal(first.closure, sample[6]);
  assert.equal(first.unread, 2);
  assert.equal(second.unread, 7);
  assert.equal(second.latest, sample[13]);
  assert.deepEqual([...first.children, ...second.children].map(n => n.children[0].outcome),
    ['dropped', 'adopted', 'adopted', 'adopted', 'dropped']);
  assert.equal(nodes.get('e07')!.parent, nodes.get('e06'));
  assert.equal(buildTree(sample.slice(0, 6)).nodes.get('e03')!.closure, undefined);
});

test('子代理未指定 parent_id 时保留自身主题，不拆分当前主干阶段', () => {
  const branch = { ...legacy[1], subagent: '链接', subtopic: '阶段B' };
  const { segments, nodes } = buildTree([
    { ...legacy[0], subtopic: '阶段A' }, branch, { ...legacy[2], subtopic: '阶段A' },
  ]);
  assert.deepEqual(segments.map(segment => segment.name), ['阶段A']);
  assert.deepEqual(ids(segments[0].roots), ['e01', 'e02', 'e03']);
  assert.equal(nodes.get('e02')!.event.subtopic, '阶段B');
  assert.equal(buildTree([branch]).segments[0].name, '默认阶段');
});

test('四路异步汇报跟随祖先，不中断当前主干主题，也不篡改原始主题', () => {
  const reports = interleaved.map((e, i) => ({ ...e, seq: i + 1, received_at: new Date(i).toISOString() }));
  const { segments, nodes } = buildTree(reports, 22);
  assert.deepEqual(segments.map(s => s.roots.map(n => n.event.seq)),
    [[1, 2], [3], [8, 11], [14], [16], [17], [19, 21], [22, 24, 25]]);
  assert.deepEqual(segments.map(s => s.nodes.length), [2, 11, 2, 1, 1, 3, 2, 3]);
  assert.deepEqual(ids(nodes.get('e03')!.children), ['e04', 'e05', 'e06', 'e07']);
  for (const n of nodes.values()) if (n.parent) assert.equal(n.segment, n.parent.segment);
  const late = nodes.get('e23')!;
  assert.equal(late.event.subtopic, '全量验收');
  assert.equal(late.segment.name, '并行开发');
  assert.equal(late.segment.end, late.event.received_at);
  assert.equal(nodes.get('e03')!.latest, late.event);
  assert.equal(nodes.get('e03')!.unread, 1);
  assert.equal(nodes.get('e17')!.closure, nodes.get('e20')!.event);
  assert.equal(nodes.get('e20')!.parent, nodes.get('e18'));
});

test('上下键跨并列方案保持结果所在层，边界不跳到无关分支', () => {
  const { nodes } = buildTree(sample);
  const jump = (id: string, direction: -1 | 1) => parallel(nodes.get(id)!, direction)?.event.event_id;
  assert.equal(jump('e05', 1), 'e07');
  assert.equal(jump('e07', -1), 'e05');
  assert.equal(jump('e09', 1), 'e11');
  assert.equal(jump('e12', -1), 'e10');
  assert.equal(jump('e12', 1), 'e14');
  assert.equal(jump('e14', 1), undefined);
  assert.equal(jump('e08', -1), undefined);
});

test('按连续同名阶段聚合，优先于 session，旧事件只在显式会话变化时分组', () => {
  const events = sample.map((e, i) => ({ ...e, session: 's' + i, subtopic: i === 14 ? '迁移准备' : e.subtopic }));
  assert.deepEqual(buildTree(events).segments.map(s => s.nodes.length), [2, 5, 7, 1]);
  const { nodes, segments } = buildTree(legacy.map((e, i) => ({ ...e, session: i < 6 ? 's1' : 's2' })), 6);
  const ask = nodes.get('e06')!;
  const answer = nodes.get('e07')!;
  assert.deepEqual(segments.map(s => s.name), ['s1', 's2']);
  assert.equal(ask.closure, answer.event);
  assert.equal(answer.parent, ask);
  assert.equal(ask.unread, 1);
  assert.equal(answer.segment, segments[0]);
  assert.equal(answer.event.session, 's2');
  assert.deepEqual(ids(segments[1].roots), ['e08']);
  const switched = legacy.map((e, i) => i === 3 ? { ...e, actor: 'claude-code' } : e);
  assert.deepEqual(buildTree(switched).segments.map(s => s.name), ['默认阶段']);
  assert.equal(buildTree(legacy).nodes.get('e04')!.related, true);
  assert.equal(buildTree(legacy.slice(0, 4)).nodes.get('e04')!.parent, undefined);
  const extra = { ...legacy[2], event_id: 'other' };
  const two = [legacy[0], extra, ...legacy.slice(2)].map((e, i) => ({ ...e, seq: i + 1 }));
  assert.equal(buildTree(two).nodes.get('e04')!.parent, undefined);
});

test('旧版相邻决策只在同一阶段和兼容会话内关联问题，解决后不改主干分段', () => {
  const histories = legacy.slice(0, 5).map(event => ({ ...event, session: 's1' }));
  const same = buildTree(histories).nodes.get('e04')!;
  assert.equal(same.related, true);
  assert.equal(same.parent?.event.event_id, 'e03');

  for (const [topic, session, expected] of [
    [undefined, 's2', ['s1', 's2']],
    [undefined, undefined, ['s1', '默认阶段']],
    ['阶段二', 's1', ['s1', '阶段二', 's1']],
    ['s2', 's2', ['s1', 's2']], // Same displayed name, different session IDs.
  ] as const) {
    const events = histories.map(event => event.type === 'problem' ? { ...event, subtopic: topic }
      : event.type === 'decision' ? { ...event, session } : event);
    for (const prefix of [events.slice(0, 4), events]) {
      const { segments, nodes } = buildTree(prefix);
      assert.deepEqual(segments.map(s => s.name), expected);
      assert.equal(nodes.get('e04')!.parent, undefined);
      assert.equal(nodes.get('e04')!.related, false);
    }
  }
});

test('问题解决后只有未走通的旧方案隐式舍弃，resolve 默认采纳，开放任务不猜结果', () => {
  const reports = sample.map((e): StoredEvent => 'outcome' in e ? { ...e, outcome: undefined } : e);
  assert.equal(buildTree(reports.slice(0, 6)).nodes.get('e05')!.outcome, undefined);
  const { nodes } = buildTree(reports);
  assert.equal(nodes.get('e05')!.outcome, 'dropped');
  assert.equal(nodes.get('e06')!.outcome, undefined);
  assert.equal(nodes.get('e07')!.outcome, 'adopted');
  const explicit = sample.map((e): StoredEvent => e.type === 'resolve' ? { ...e, outcome: 'dropped' } : e);
  const alternatives = buildTree(explicit);
  assert.equal(alternatives.nodes.get('e03')!.closure, explicit[6]);
  assert.equal(alternatives.nodes.get('e07')!.outcome, 'dropped');
  assert.equal(nodes.get('e14')!.outcome, undefined);
  assert.equal(buildTree(reports.slice(0, 7).map((e, i) => i === 6 ? { ...e, parent_id: 'e04' } : e))
    .nodes.get('e03')!.closure?.seq, 7);
});

test('方法只按显式父节点分叉，闭环时仅推断同一问题下未标记的早期叶节点', () => {
  const [start, update, problem, , fix] = legacy;
  assert.ok(update.type === 'progress' && problem.type === 'problem' && fix.type === 'resolve');
  const method = { ...update, type: 'method' as const, parent_id: problem.event_id };
  const events = [
    start, problem,
    { ...update, type: 'method' as const, event_id: 'adjacent' },
    { ...method, event_id: 'leaf' },
    { ...method, event_id: 'chosen', outcome: 'adopted' as const },
    { ...method, event_id: 'discarded', outcome: 'dropped' as const },
    { ...method, event_id: 'measured' },
    { ...update, parent_id: 'measured', outcome: 'dropped' as const },
    { ...problem, event_id: 'nested', parent_id: problem.event_id },
    { ...method, event_id: 'nested-leaf', parent_id: 'nested' },
    { ...method, event_id: 'verified' },
    { ...fix, parent_id: 'verified' },
    { ...method, event_id: 'late' },
  ].map((e, i) => ({ ...e, seq: i + 1, base_version: i }));
  const before = buildTree(events.slice(0, -2));
  assert.equal(before.nodes.get('leaf')!.outcome, undefined);
  assert.equal(before.nodes.get('discarded')!.outcome, 'dropped');
  const { nodes } = buildTree(events);
  assert.equal(nodes.get('adjacent')!.parent, undefined);
  assert.equal(nodes.get('leaf')!.outcome, 'dropped');
  assert.equal('outcome' in nodes.get('leaf')!.event, false);
  assert.equal(nodes.get('chosen')!.outcome, 'adopted');
  assert.equal(nodes.get('discarded')!.outcome, 'dropped');
  for (const id of ['adjacent', 'measured', 'nested-leaf', 'verified', 'late']) {
    assert.equal(nodes.get(id)!.outcome, undefined, id);
  }
  assert.equal(nodes.get(fix.event_id)!.parent, nodes.get('verified'));
  assert.equal(nodes.get(problem.event_id)!.closure, nodes.get(fix.event_id)!.event);
  assert.equal(isBranch(nodes.get('measured')!), false);
});

test('精简模式保留方法及其未标记结果，前后相同的轮询分别成组', () => {
  const update = legacy[1];
  assert.ok(update.type === 'progress');
  const events = [
    legacy[0], update, update, update,
    { ...update, type: 'method' as const },
    { ...update, parent_id: 'p5' },
    update, update, update,
  ].map((e, i) => ({ ...e, event_id: 'p' + (i + 1), seq: i + 1, base_version: i }));
  const clusters = projectTree(buildTree(events)).membership;
  assert.deepEqual([...clusters.keys()], ['p2', 'p3', 'p4', 'p7', 'p8', 'p9']);
  assert.notEqual(clusters.get('p2'), clusters.get('p7'));
});
