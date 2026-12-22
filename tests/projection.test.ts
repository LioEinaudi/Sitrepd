import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createReplayPlan, layoutTree } from '../web/layout.js';
import { NODE_KINDS, nodeKind, projectTree, type NodeKind } from '../web/projection.js';
import { buildTree } from '../web/tree.js';
import type { ReportEvent, StoredEvent } from '../web/types.js';
import { interleaved } from './interleaved.js';

function store(events: ReportEvent[]): StoredEvent[] {
  return events.map((event, i) => ({ ...event, base_version: i, seq: i + 1, received_at: new Date(i).toISOString() }));
}

function read(file: string): ReportEvent[] {
  return readFileSync(file, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
}

const method = read('demo/method.ndjson');
const project = read('demo/project-en.ndjson');
const demos = [method, ...['docs-move', 'docs-index', 'docs-suggest', 'docs-localize']
  .map(task => project.filter(e => e.task_id === task))];
const fields = (event_id: string, subtopic = 'A') => ({
  v: 1 as const, task_id: 'dense', event_id, actor: 'lead', text: event_id, next: 'check', subtopic, base_version: 0,
});
const start = { ...fields('start'), type: 'start' as const };
const stages: ReportEvent[] = [
  start,
  { ...fields('dispatch'), type: 'decision' },
  { ...fields('method'), type: 'method', parent_id: 'dispatch' },
  { ...fields('fast'), type: 'progress', parent_id: 'dispatch', outcome: 'adopted' },
  { ...fields('issue', 'B'), type: 'problem' },
  { ...fields('ask', 'B'), type: 'ask' },
  { ...fields('answer', 'B'), type: 'answer', ref: 'ask' },
  { ...fields('retry'), type: 'decision' },
  { ...fields('late'), type: 'progress', parent_id: 'method' },
  { ...fields('fix'), type: 'resolve', parent_id: 'retry', ref: 'issue', evidence: 'passed' },
  { ...fields('end'), type: 'finish', result: 'done' },
];

test('default Compact preserves all five demo inventories and the eleven canonical categories', () => {
  assert.deepEqual(demos.map(events => layoutTree(projectTree(buildTree(store(events)))).tiles.size), [7, 15, 3, 3, 3]);
  const tree = buildTree(store(stages));
  assert.deepEqual([...tree.nodes.values()].map(nodeKind),
    ['start', 'decision', 'method', 'result', 'problem', 'ask', 'answer', 'decision', 'result', 'resolve', 'finish']);
  assert.deepEqual(tree.segments.map(s => s.name), ['A', 'B', 'A']);
  const hide = (...keys: NodeKind[]) => new Set(NODE_KINDS.filter(k => !keys.includes(k)));
  const view = projectTree(tree, { visibleNodeKinds: hide('method', 'resolve', 'answer', 'decision') });
  assert.equal(view.byReceipt.get('issue')!.source.closure?.event_id, 'fix');
  assert.equal(view.byReceipt.get('ask')!.source.closure?.event_id, 'answer');
  assert.equal(view.byReceipt.get('late')!.source.parent?.event.event_id, 'method');
  assert.equal(view.byReceipt.get('late')!.parent?.type, 'junction');
  const { tiles } = layoutTree(view);
  assert.ok(tiles.get('late')!.y < tiles.get('fast')!.y);
  assert.ok(tiles.get('late')!.x < tiles.get('issue')!.x);
});

test('all 2,048 masks preserve every surviving card, nearest ancestor, root slot, stage and lane', () => {
  assert.equal(NODE_KINDS.length, 11);
  const fixtures = [...demos, interleaved, stages].map(events => buildTree(store(events)));
  for (let bits = 0; bits < 2 ** NODE_KINDS.length; bits++) {
    const visibleNodeKinds = new Set(NODE_KINDS.filter((_, i) => bits & (1 << i)));
    for (const tree of fixtures) {
      const nodes = [...tree.nodes.values()].filter(n => visibleNodeKinds.has(nodeKind(n)));
      const view = projectTree(tree, { visibleNodeKinds });
      const { tiles, frames, edges } = layoutTree(view);
      assert.equal(view.bySeq.length, tree.nodes.size + 1);
      assert.deepEqual([...tiles.keys()], nodes.map(n => n.event.event_id));
      assert.deepEqual(frames.map(f => f.segment.index), tree.segments
        .filter(s => nodes.some(n => n.segment === s)).map(s => s.index));
      assert.equal(view.latest?.source, nodes.at(-1));
      const roots = new Set<number>();
      for (const node of nodes) {
        const item = view.bySeq[node.event.seq]!;
        assert.equal(item.source, node);
        assert.equal(view.byReceipt.get(node.event.event_id), item);
        let root = node, ancestor = node.parent;
        while (root.parent) root = root.parent;
        while (ancestor && !visibleNodeKinds.has(nodeKind(ancestor))) ancestor = ancestor.parent;
        assert.equal(item.ancestor, ancestor);
        assert.equal(item.root, root);
        roots.add(root.event.seq);
      }
      assert.deepEqual(view.roots.map(item => item.root.event.seq), [...roots].sort((a, b) => a - b));
      for (const item of view.items) {
        if (item.type === 'junction') assert.ok(!tiles.has(item.id) && item.children.length >= 2);
        if (item.parent) assert.ok(edges.some(e => e.from.id === item.parent!.id && e.to.id === item.id));
        const lanes = item.children.map(c => tiles.get(c.id)?.y).filter(y => y !== undefined);
        assert.ok(lanes.every((y, i) => !i || lanes[i - 1] < y));
      }
      for (const edge of edges) if (edge.kind === 'merge') {
        assert.equal(edge.from.node.outcome, 'adopted');
        assert.equal(edge.from.node.children.length, 0);
        assert.equal(edge.to.id, view.roots.find(r => r.root.event.seq > edge.from.node.event.seq)?.id);
      }
    }
  }
});

const trunk: ReportEvent[] = Array.from({ length: 7 }, (_, i) => i % 2
  ? { ...fields('d' + i), type: 'decision' }
  : { ...fields('d' + i), type: 'progress', ...(i === 0 ? { files: ['test.ts'] } : { detail: 'checked' }) });
const dense: ReportEvent[] = [
  start, ...trunk,
  { ...fields('issue'), type: 'problem' },
  { ...fields('first'), type: 'progress', parent_id: 'issue' },
  { ...fields('a'), type: 'progress', parent_id: 'first' },
  { ...fields('b'), type: 'progress', parent_id: 'a' },
  { ...fields('c'), type: 'progress', parent_id: 'b' },
  { ...fields('fix'), type: 'resolve', ref: 'issue', parent_id: 'c', evidence: 'passed' },
];

test('the mask sees original categories even after resolution or suppression of their parents', () => {
  const history = store([
    start, { ...fields('trunk'), type: 'progress', outcome: 'adopted' },
    { ...fields('issue'), type: 'problem' },
    { ...fields('rejected'), type: 'progress', parent_id: 'issue' },
    { ...fields('method'), type: 'method', parent_id: 'issue' },
    { ...fields('observed'), type: 'progress', parent_id: 'method' },
    { ...fields('fix'), type: 'resolve', ref: 'issue', parent_id: 'observed', evidence: 'verified' },
  ]);
  const tree = buildTree(history);
  assert.equal(tree.nodes.get('rejected')!.outcome, 'dropped');
  const view = projectTree(tree, { visibleNodeKinds: new Set(['progress', 'attempt', 'result']) });
  assert.deepEqual(view.items.filter(i => i.type === 'event').map(i => [i.id, i.kind]),
    [['trunk', 'progress'], ['rejected', 'attempt'], ['observed', 'result']]);
  assert.throws(() => projectTree(tree, { replayHorizon: 6 }), /prefix/);
  const plan = createReplayPlan(history, 0, false);
  for (const cursor of [6, 7, 6]) {
    const state = plan.at(cursor, { visibleNodeKinds: new Set(['attempt']) });
    assert.equal(state.scene.tiles.get('rejected')!.node.outcome, cursor === 7 ? 'dropped' : undefined);
    assert.equal(state.tree.nodes.get('issue')!.closure?.event_id, cursor === 7 ? 'fix' : undefined);
  }
});

test('reporter boundaries, sequence gaps and protected choices interrupt otherwise eligible runs', () => {
  const transition = projectTree(buildTree(store(trunk.map((e, i) => i < 4 ? e : { ...e, actor: 'other' }))));
  assert.deepEqual(transition.items.map(i => i.id), ['@d:d0', 'd3', 'd4', 'd5', 'd6']);
  const crossStage = trunk.map((e, i) => i < 4 ? e : { ...e, actor: 'other', subtopic: 'B' });
  assert.deepEqual(projectTree(buildTree(store(crossStage))).items.map(i => i.id), ['@d:d0', 'd3', 'd4', 'd5', 'd6']);
  const gap = store(trunk);
  gap.splice(3, 1);
  assert.deepEqual(projectTree(buildTree(gap)).items.map(i => i.id), ['@d:d0', '@d:d4']);
  const chain = dense.map((e): ReportEvent => e.event_id === 'b'
    ? { ...fields('b'), type: 'decision', parent_id: 'a' } : e);
  assert.equal(projectTree(buildTree(store(chain))).capsules.has('@d:a'), false);
});

test('interleaved trunk choices and investigation details collapse independently with exact unread and routing', () => {
  const tree = buildTree(store(dense), 11);
  const view = projectTree(tree, { spotlight: true });
  assert.deepEqual(view.items.map(i => i.id), ['start', '@d:d0', 'issue', 'first', '@d:a', 'fix']);
  assert.deepEqual([...view.capsules.values()].map(c => [c.firstSeq, c.lastSeq, c.count, c.unread, c.latestTitle]),
    [[2, 8, 7, 0, 'd6'], [11, 13, 3, 2, 'c']]);
  assert.equal(view.byReceipt.get('d3')!, view.bySeq[8]);
  assert.equal(view.byId.get('first')!.dimmed, true);
  assert.equal(view.byId.get('@d:d0')!.dimmed, false);
  assert.equal(view.byId.get('@d:a')!.dimmed, true);
  assert.equal(view.byId.get('fix')!.ancestor?.event.event_id, 'first');
  const { edges } = layoutTree(view);
  assert.ok(edges.some(e => e.from.id === 'first' && e.to.id === '@d:a'));
  assert.ok(edges.some(e => e.from.id === '@d:a' && e.to.id === 'fix'));
  const focus = projectTree(tree, { focusedId: 'd3' });
  assert.equal(focus.states.get('d3'), 'visible');
  assert.equal(focus.states.get('b'), 'capsule');
  const expandedCapsuleIds = new Set(['@d:a', '@d:d0']);
  assert.equal(projectTree(tree, { expandedCapsuleIds }).items.length, dense.length);
  for (const hidden of ['start', 'decision', undefined]) {
    const visibleNodeKinds = new Set(NODE_KINDS.filter(kind => kind !== hidden));
    const filtered = projectTree(tree, { expandedCapsuleIds, visibleNodeKinds });
    assert.equal(filtered.capsules.get('@d:a')?.expanded, true);
    assert.equal(filtered.capsules.get('@d:d0')?.expanded, hidden === 'decision' ? undefined : true);
  }
  expandedCapsuleIds.delete('@d:d0');
  assert.equal(projectTree(tree, { compactMode: 'full', expandedCapsuleIds }).items.length, dense.length);
  const back = projectTree(tree, { expandedCapsuleIds });
  assert.equal(back.states.get('d3'), 'capsule');
  assert.equal(back.states.get('b'), 'visible');
  const foldedBranchIds = new Set(['issue']);
  const folded = projectTree(tree, { foldedBranchIds });
  assert.equal(folded.states.get('fix'), 'branch-folded');
  assert.equal(folded.latest?.id, 'issue');
  const visibleNodeKinds = new Set(NODE_KINDS.filter(k => k !== 'problem' && k !== 'decision'));
  const masked = projectTree(tree, { foldedBranchIds, visibleNodeKinds });
  assert.equal(masked.states.get('fix'), 'visible');
  assert.equal(masked.states.get('d0'), 'visible');
  assert.equal(masked.states.get('d3'), 'masked');
  assert.equal(tree.nodes.get('issue')!.unread, 3);
});

test('appends preserve capsule identity, late children split an expanded run and structural choices stay visible', () => {
  const expandedCapsuleIds = new Set(['@d:d0']);
  const earlier = projectTree(buildTree(store(dense.slice(0, 4))));
  const extended = projectTree(buildTree(store(dense)), { expandedCapsuleIds });
  assert.equal(earlier.latest?.id, extended.membership.get('d6')!.id);
  assert.equal(extended.membership.get('d6')!.expanded, true);
  const expandedMemberIds = new Set(extended.capsules.get('@d:d0')!.members.map(n => n.event.event_id));
  const dispatched = buildTree(store([...dense, { ...fields('late'), type: 'progress', parent_id: 'd3' }]));
  const split = projectTree(dispatched, { expandedCapsuleIds, expandedMemberIds });
  assert.deepEqual([...split.capsules.values()].map(c => [c.id, c.count, c.expanded]),
    [['@d:d0', 3, true], ['@d:d4', 3, true], ['@d:a', 3, false]]);
  assert.equal(split.membership.has('d3'), false);
  for (const outcome of ['adopted', 'dropped'] as const) {
    const protectedRun = projectTree(buildTree(store(trunk.map(e => e.event_id === 'd3'
      ? { ...fields('d3'), type: 'decision', outcome } : e))));
    assert.deepEqual(protectedRun.items.map(i => i.id), ['@d:d0', 'd3', '@d:d4']);
  }
});

test('sparse replay preserves raw cursors, prefix semantics and complete recovery', () => {
  const events = store([...dense, { ...fields('late'), type: 'progress', parent_id: 'd3' }]);
  const plan = createReplayPlan(events, 6, false);
  const visibleNodeKinds = new Set(NODE_KINDS.filter(k => k !== 'resolve' && k !== 'start'));
  for (const cursor of [1, 4, 7, 11, 13, 14, 15, 13, 7, 1]) {
    const options = { compactMode: 'compact' as const, visibleNodeKinds };
    const { projection, tree, scene } = plan.at(cursor, options);
    const expected = projectTree(buildTree(events.slice(0, cursor), 6), options);
    assert.deepEqual([...scene.tiles.keys()], [...layoutTree(expected).tiles.keys()]);
    assert.equal(tree.nodes.size, cursor);
    assert.equal(tree.nodes.get('issue')?.closure?.seq, cursor >= 14 ? 14 : undefined);
    assert.equal(projection!.bySeq[cursor]?.id, expected.bySeq[cursor]?.id);
    assert.equal(projection!.latest?.id, expected.latest?.id);
    assert.deepEqual([...projection!.capsules.values()].map(c => [c.lastSeq, c.unread, c.latestTitle]),
      [...expected.capsules.values()].map(c => [c.lastSeq, c.unread, c.latestTitle]));
    assert.equal(plan.at(cursor).scene.tiles.size, cursor);
  }
});

test('sparse replay clears off-center tracks and connects every merge to a hidden fork', () => {
  const history = store([
    start,
    { ...fields('dispatch'), type: 'decision' },
    { ...fields('left'), type: 'method', parent_id: 'dispatch' },
    { ...fields('right'), type: 'method', parent_id: 'dispatch' },
    { ...fields('p'), type: 'progress', parent_id: 'left' },
    { ...fields('q'), type: 'progress', parent_id: 'p' },
    { ...fields('late'), type: 'progress', parent_id: 'start', outcome: 'adopted' },
    { ...fields('end'), type: 'finish', result: 'done' },
  ]);
  const fork = store([
    { ...fields('problem'), type: 'problem' },
    { ...fields('a'), type: 'progress', parent_id: 'problem', outcome: 'adopted' },
    { ...fields('b'), type: 'progress', parent_id: 'problem', outcome: 'adopted' },
    ...history.slice(1, 4),
  ]);
  for (const narrow of [true, false]) {
    const visibleNodeKinds = new Set(NODE_KINDS.filter(k => k !== 'decision' && k !== 'method'));
    const { scene } = createReplayPlan(history, 0, narrow).at(history.length, { visibleNodeKinds });
    const q = scene.tiles.get('q')!;
    assert.ok(scene.edges.find(e => e.from.id === 'p' && e.kind === 'spine')!.via! < q.y);
    assert.ok(scene.edges.find(e => e.from.id === 'late' && e.kind === 'merge')!.via! < q.y);
    const mask = new Set(NODE_KINDS.filter(k => k !== 'decision'));
    const view = projectTree(buildTree(fork), { visibleNodeKinds: mask });
    const merges = layoutTree(view, new Set(), narrow).edges.filter(e => e.kind === 'merge');
    assert.equal(merges.length, 2);
    assert.ok(merges.every(e => e.to.junction && (e.inlet ?? .5) === .5));
  }
});

test('sparse replay bounds include delayed merges above a prefix with wider future lanes', () => {
  const history = store([
    start,
    { ...fields('middle'), type: 'decision' },
    { ...fields('late'), type: 'progress', parent_id: 'start', outcome: 'adopted' },
    { ...fields('end'), type: 'decision' },
    ...Array.from({ length: 5 }, (_, i): ReportEvent => ({
      ...fields('lane' + i), type: 'progress', parent_id: 'end',
    })),
  ]);
  for (const narrow of [true, false]) {
    const plan = createReplayPlan(history, 0, narrow);
    for (const options of [{ compactMode: 'compact' as const }, { visibleNodeKinds: new Set(NODE_KINDS) }]) {
      const { bounds, edges } = plan.at(4, options).scene;
      const via = edges.find(e => e.kind === 'merge')!.via!;
      assert.ok(via > 0 && bounds.y <= via - 4);
    }
  }
});

test('1k, 5k, 10k and 16k deep projections bound parent reads and receipt indexes linearly', () => {
  for (const n of [1_000, 5_000, 10_000, 16_000]) {
    const reports: ReportEvent[] = Array.from({ length: n }, (_, i) => i === 0 ? { ...start, event_id: '0' }
      : { ...fields(String(i)), type: 'progress', parent_id: String(i - 1), ...(i === n - 1 ? { outcome: 'adopted' } : {}) });
    const tree = buildTree(store(reports));
    let reads = 0;
    for (const node of tree.nodes.values()) {
      const parent = node.parent;
      Object.defineProperty(node, 'parent', { get() { reads++; return parent; } });
    }
    const view = projectTree(tree);
    assert.equal(view.byReceipt.size, n);
    assert.equal(view.membership.size, n - 2);
    assert.equal(view.items.length, 3);
    const hidden = projectTree(tree, { visibleNodeKinds: new Set(['start', 'result']) });
    assert.equal(hidden.latest?.ancestor?.event.event_id, '0');
    assert.equal(hidden.items.length, 2);
    assert.ok(reads < 20 * n);
  }
});
