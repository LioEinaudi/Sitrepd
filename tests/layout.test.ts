import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { ReportEvent, StoredEvent } from '../web/types.js';
import { createReplayPlan, curve, layoutTree, type Box, type Edge } from '../web/layout.js';
import { buildTree, parallel, type EventTree, type TreeNode } from '../web/tree.js';
import { projectTree } from '../web/projection.js';
import { interleaved } from './interleaved.js';
import { noiseEvents } from './noise.js';

const fixture = (file: string) => readFileSync(file, 'utf8').trim().split(/\r?\n/).map((line, i) => ({
  ...(JSON.parse(line) as ReportEvent), seq: i + 1, received_at: new Date(i).toISOString(),
}));
const sample = fixture('demo/fusion.ndjson');

// Each array is a topic. Zero starts a spine node, other numbers identify
// an earlier event by sequence, possibly in a different topic.
function trace(...topics: number[][]) {
  const events: StoredEvent[] = [];
  for (const [i, parents] of topics.entries()) {
    for (const parent of parents) {
      const seq = events.length + 1;
      const common = {
        v: 1 as const, task_id: 'test', actor: 'test', subtopic: '主题' + i, event_id: String(seq),
        seq, base_version: seq - 1, text: 'test', next: 'test', received_at: new Date(seq).toISOString(),
      };
      events.push(seq === 1 ? { ...common, type: 'start' }
        : { ...common, type: 'progress', parent_id: parent ? String(parent) : undefined });
    }
  }
  return buildTree(events);
}

const right = (box: Box) => box.x + box.width;
const bottom = (box: Box) => box.y + box.height;
type Layout = ReturnType<typeof layoutTree>;

function links(layout: Layout, kind: Edge['kind']) {
  return layout.edges.filter(e => e.kind === kind).map(e => [e.from.node.event.seq, e.to.node.event.seq]);
}

function checkLayout({ tiles, edges, frames, bounds }: Layout, reserved = false) {
  const visible = [...tiles.values()];
  for (const [i, frame] of frames.entries()) {
    if (i) assert.ok(right(frames[i - 1]) < frame.x);
    assert.ok(right(frame) <= right(bounds));
    assert.ok(frame.y >= bounds.y && bottom(frame) <= bottom(bounds));
    const inside = visible.filter(t => t.node.segment === frame.segment);
    const narrow = inside[0].width === 114;
    assert.equal(frame.y, Math.min(...inside.map(t => t.y)) - (narrow ? 48 : 54));
    assert.equal(bottom(frame), Math.max(...inside.map(bottom)) + (narrow ? 14 : 24));
  }
  for (const [i, a] of visible.entries()) {
    const frame = frames.find(f => f.segment === a.node.segment)!;
    assert.ok(a.x > frame.x && a.y > frame.y && right(a) < right(frame) && bottom(a) < bottom(frame));
    for (const b of visible.slice(i + 1)) {
      assert.ok(right(a) < b.x || right(b) < a.x || bottom(a) < b.y || bottom(b) < a.y,
        `节点 #${a.node.event.seq} 与 #${b.node.event.seq} 重叠`);
    }
    const incoming = edges.filter(e => e.to === a);
    assert.equal(new Set(incoming.map(e => e.inlet ?? .5)).size, incoming.length, '入边箭头不能重叠');
    if (a.node.parent) assert.equal(incoming.length, 1);
    if (i) assert.ok(incoming.length > 0, `#${a.node.event.seq} 无入边`);
    if (a.node.outcome === 'dropped' && !a.node.children.length) assert.ok(!edges.some(e => e.from === a));
  }
  for (const edge of edges) {
    const { from, to, kind } = edge;
    assert.ok(from.node.event.seq < to.node.event.seq && right(from) < to.x);
    const path = curve(edge);
    assert.ok(path.startsWith(`M ${right(from)} ${from.y + from.height / 2} `));
    if (kind === 'fork' || kind === 'step') assert.equal(from.node, to.node.parent);
    if (kind === 'merge') {
      assert.equal(from.node.outcome, 'adopted');
      assert.equal(to, visible.find(t => t.node.event.seq > from.node.event.seq && !t.node.parent));
      if (edge.via !== undefined) {
        assert.ok(edge.via >= 0 && edge.via <= bottom(bounds));
        assert.ok(edge.exit! >= right(from) && edge.exit! < to.x);
        const bypass = edge.via;
        assert.ok(!visible.some(t => t.x >= edge.exit! && t.x < to.x && t.y <= bypass && bottom(t) >= bypass),
          '跨主干合流线不能穿过中间的节点');
      }
    }
    if ((kind === 'step' && (!reserved || from.y === to.y)) || (kind === 'spine' && edge.via === undefined)) {
      assert.equal(from.y, to.y);
      assert.ok(path.endsWith(` H ${to.x}`));
      assert.ok(!visible.some(t => t.y === from.y && t.x > from.x && t.x < to.x), '水平线穿过其他节点');
    } else {
      assert.ok(path.includes(' C '));
      const inlet = edge.inlet ?? .5;
      assert.ok(inlet > 0 && inlet < 1);
      assert.ok(path.endsWith(` H ${to.x}`) || path.endsWith(` ${to.x} ${to.y + to.height * inlet}`));
    }
  }
}

test('排障双方案和三路子任务对齐扇出，单条结果水平续接，只有获采纳的终点合流', () => {
  const tree = buildTree(sample);
  for (const narrow of [false, true]) {
    const layout = layoutTree(tree, new Set(), narrow);
    checkLayout(layout);
    const { tiles, frames, bounds } = layout;
    assert.equal(tiles.size, 15);
    assert.deepEqual(frames.map(f => f.segment.name), [sample[0].subtopic, sample[2].subtopic, sample[7].subtopic]);
    assert.deepEqual(links(layout, 'spine'), [[1, 2], [2, 3]]);
    assert.deepEqual(links(layout, 'fork'), [[3, 4], [3, 6], [8, 9], [8, 11], [8, 13]]);
    assert.deepEqual(links(layout, 'step'), [[4, 5], [6, 7], [9, 10], [11, 12], [13, 14]]);
    assert.deepEqual(links(layout, 'merge'), [[7, 8], [10, 15], [12, 15]]);
    const inlets = layout.edges.filter(e => e.to.node.event.seq === 15).map(e => e.inlet!);
    assert.ok(inlets[0] < inlets[1], '汇总节点的两条采纳路径必须有各自可见的箭头');
    for (const [origin, children, next] of [
      ['e03', ['e04', 'e06'], 'e08'], ['e08', ['e09', 'e11', 'e13'], 'e15'],
    ] as const) {
      const starts = children.map(id => tiles.get(id)!);
      assert.equal(new Set(starts.map(t => t.x)).size, 1);
      for (let i = 1; i < starts.length; i++) assert.ok(starts[i].y > bottom(starts[i - 1]));
      const parent = tiles.get(origin)!;
      assert.equal(parent.y, tiles.get(next)!.y);
      assert.equal(parent.y, (starts[0].y + starts.at(-1)!.y) / 2);
      for (const start of starts) {
        const result = tiles.get(start.node.children[0].event.event_id)!;
        assert.ok(tiles.get(next)!.x > right(result));
      }
    }
    assert.ok(bounds.width * (narrow ? .22 : .62) < (narrow ? 304 : 1352));
  }
});

test('两种方法与各自结果在宽窄画布上水平续接，只有修复节点向下游合流', () => {
  const reports = fixture('demo/method.ndjson');
  const tree = buildTree([...reports, {
    ...reports[0], type: 'progress', event_id: 'next', text: 'Monitoring', next: 'Verify', base_version: 7, seq: 8,
  }]);
  assert.equal(parallel(tree.nodes.get('m1')!, 1), tree.nodes.get('m2'));
  assert.equal(parallel(tree.nodes.get('r2')!, -1), tree.nodes.get('r1'));
  for (const narrow of [false, true]) {
    const scene = layoutTree(projectTree(tree), new Set(), narrow);
    checkLayout(scene);
    assert.equal(scene.tiles.size, 8);
    assert.deepEqual(links(scene, 'fork'), [[2, 3], [2, 5]]);
    assert.deepEqual(links(scene, 'step'), [[3, 4], [5, 6], [6, 7]]);
    assert.deepEqual(links(scene, 'merge'), [[7, 8]]);
  }
});

test('下游到达后才合流，分别折叠主节点恢复直连，重新展开位置可复现', () => {
  assert.deepEqual(links(layoutTree(buildTree(sample.slice(0, 7))), 'merge'), []);
  assert.deepEqual(links(layoutTree(buildTree(sample.slice(0, 14))), 'merge'), [[7, 8]]);
  const tree = buildTree(sample);
  const full = layoutTree(tree);
  for (const folded of [['e03'], ['e08'], ['e03', 'e08']]) {
    const scene = layoutTree(tree, new Set(folded));
    checkLayout(scene);
    assert.ok(scene.bounds.width < full.bounds.width);
    assert.deepEqual(links(scene, 'spine'), [[1, 2], [2, 3],
      ...(folded.includes('e03') ? [[3, 8]] : []), ...(folded.includes('e08') ? [[8, 15]] : [])]);
    assert.deepEqual(links(scene, 'merge'), [
      ...(folded.includes('e03') ? [] : [[7, 8]]), ...(folded.includes('e08') ? [] : [[10, 15], [12, 15]])]);
    assert.equal(scene.tiles.size, 15 - (folded.includes('e03') ? 4 : 0) - (folded.includes('e08') ? 6 : 0));
  }
  assert.deepEqual(layoutTree(tree), full);
});

test('嵌套分支收起再展开时节点不跳动，阶段框与绕行线跟随布局原点', () => {
  const tree = trace([0, 1, 1, 2, 2, 2, 0]);
  for (const narrow of [false, true]) {
    const full = layoutTree(tree, new Set(), narrow);
    const anchor = full.tiles.get('2')!;
    const folded = layoutTree(tree, new Set(['2']), narrow, anchor);
    checkLayout(folded);
    assert.deepEqual(folded.tiles.get('2'), anchor);
    assert.ok(folded.bounds.y > 0);
    assert.deepEqual(layoutTree(tree, new Set(), narrow, folded.tiles.get('2')), full);
  }
});

test('未有胜出分支时保留主线，绕开中间车道；折叠后回到水平短箭头', () => {
  const tree = trace([0, 1, 1, 1, 3, 0]);
  for (const state of [undefined, 'dropped'] as const) {
    for (const id of ['2', '4', '5']) tree.nodes.get(id)!.outcome = state;
    const scene = layoutTree(tree);
    checkLayout(scene);
    assert.deepEqual(links(scene, 'merge'), []);
    assert.deepEqual(links(scene, 'spine'), [[1, 6]]);
    assert.ok(scene.edges.find(e => e.kind === 'spine')!.via! < scene.tiles.get('2')!.y);
    const folded = layoutTree(tree, new Set(['1']));
    checkLayout(folded);
    assert.equal(folded.edges[0].via, undefined);
  }
});

test('仅有一条进行中分支时，主线在到达首个子节点之前完成转弯', () => {
  for (const narrow of [false, true]) {
    const scene = layoutTree(trace([0, 1], [0]), new Set(), narrow);
    checkLayout(scene);
    const bypass = scene.edges.find(e => e.kind === 'spine')!;
    const firstTurn = curve(bypass).split(' H ')[0].split(' ').slice(-2).map(Number);
    const child = scene.tiles.get('2')!;
    assert.ok(firstTurn[0] <= child.x && firstTurn[1] < child.y);
  }
});

test('跨主题结果沿原车道继续，展开和折叠均不产生空框', () => {
  const tree = trace([0, 1, 1], [2, 3], [0]);
  tree.nodes.get('4')!.outcome = 'adopted';
  const scene = layoutTree(tree);
  checkLayout(scene);
  assert.deepEqual(links(scene, 'step'), [[2, 4], [3, 5]]);
  assert.deepEqual(links(scene, 'merge'), [[4, 6]]);
  assert.deepEqual(scene.frames.map(f => f.segment.name), ['主题0', '主题2']);
  const folded = layoutTree(tree, new Set(['1']));
  checkLayout(folded);
  assert.deepEqual([...folded.tiles.keys()], ['1', '6']);
  assert.deepEqual(folded.frames.map(f => f.segment.index), [0, 1]);
  assert.deepEqual(links(folded, 'spine'), [[1, 6]]);
});

test('交错分支横向错开后复用轨道，延后收到的采纳结果合流至其后的主干', () => {
  const tree = trace([0, 1, 0, 3], [2, 4, 0]);
  tree.nodes.get('5')!.outcome = 'adopted';
  tree.nodes.get('6')!.outcome = 'adopted';
  const scene = layoutTree(tree);
  checkLayout(scene);
  assert.deepEqual(links(scene, 'merge'), [[5, 7], [6, 7]]);
  assert.deepEqual(links(scene, 'spine'), [[1, 3]]);
  assert.equal(scene.tiles.get('2')!.y, scene.tiles.get('4')!.y);
  assert.ok(right(scene.tiles.get('5')!) < scene.tiles.get('3')!.x);
  assert.ok(scene.edges.find(e => e.from.node.event.seq === 5)!.via !== undefined);
});

test('25 条交替汇报仅并行开发占五行，其余主题紧贴主干，晚到合流绕开中间节点', () => {
  const reports = interleaved.map((e, i) => ({ ...e, seq: i + 1, received_at: new Date(i).toISOString() }));
  const tree = buildTree(reports);
  for (const narrow of [false, true]) {
    const single = narrow ? 176 : 230;
    const tallest = single + 4 * (narrow ? 154 : 216);
    const scene = layoutTree(tree, new Set(), narrow);
    checkLayout(scene);
    assert.equal(scene.tiles.size, 25);
    assert.equal(scene.bounds.height, tallest);
    assert.deepEqual(scene.frames.map(f => f.height), [single, tallest, single, single, single, single, single, single]);
    const spine = [...scene.tiles.values()].filter(t => !t.node.parent);
    assert.equal(new Set(spine.map(t => t.y)).size, 1);
    assert.deepEqual(links(scene, 'merge'), [[9, 11], [10, 11], [15, 16], [23, 24], [20, 21]]);
    const delayed = scene.edges.filter(e => e.kind === 'merge');
    assert.ok(delayed.every(e => e.via !== undefined));
    for (const a of delayed) for (const b of delayed) {
      if (a !== b && a.exit! < b.to.x && b.exit! < a.to.x) assert.notEqual(a.via, b.via);
    }
    const folded = layoutTree(tree, new Set(['e03']), narrow);
    checkLayout(folded);
    assert.equal(folded.tiles.size, 15);
    assert.ok(folded.frames.every(f => f.height === single));
    assert.deepEqual(links(folded, 'merge'), [[20, 21]]);
  }
});

test('相继晚到的分支及其合流线在区间结束后复用高度', () => {
  const tree = trace([0, 1, 0, 2, 0, 5, 0, 6, 0]);
  for (const id of ['4', '8']) tree.nodes.get(id)!.outcome = 'adopted';
  const scene = layoutTree(tree);
  checkLayout(scene);
  const merges = scene.edges.filter(e => e.kind === 'merge');
  assert.deepEqual(links(scene, 'merge'), [[4, 5], [8, 9]]);
  assert.equal(merges[0].via, merges[1].via);
  assert.ok(scene.bounds.height < 300);
});

test('混合挂载远近祖先、深层嵌套及跨段时，节点不重叠且归属各自主题框', () => {
  const tree = trace([0, 0, 1, 3, 2, 1], [5, 0, 4, 8, 1, 7, 8], [2, 9, 6, 4], [0, 0, 3, 11, 12]);
  for (const narrow of [false, true]) {
    const full = layoutTree(tree, new Set(), narrow);
    assert.equal(full.tiles.size, tree.nodes.size);
    checkLayout(full);
    checkLayout(layoutTree(tree, new Set(['3', '8']), narrow));
    checkLayout(layoutTree(trace([0, 1, 2, 3, 0, ...Array(12).fill(5), 0, 18, 19]), new Set(), narrow));
  }
});

test('16,000 层单子链迭代排成一条水平车道，首节点折叠后只剩自身', () => {
  const depth = 16_000;
  const tree = trace(Array.from({ length: depth }, (_, i) => i));
  const { tiles, edges } = layoutTree(tree);
  assert.equal(tiles.size, depth);
  assert.equal(edges.length, depth - 1);
  assert.ok(edges.every(e => e.kind === 'step' && right(e.from) < e.to.x && e.from.y === e.to.y));
  assert.deepEqual([...layoutTree(tree, new Set(['1'])).tiles.keys()], ['1']);
  const plan = createReplayPlan([...tree.nodes.values()].map(n => n.event), 1, false);
  assert.equal(plan.at(depth).tree.nodes.get('1')!.size, depth);
  assert.equal(plan.at(2).tree.nodes.get('1')!.unread, 1);
  assert.equal(plan.at(depth).scene.edges.length, depth - 1);
});

function topology({ nodes, segments }: EventTree, scene: Layout) {
  const ids = (list: TreeNode[]) => list.map(n => n.event.seq);
  return {
    segments: segments.map(s => [s.index, s.name, s.start, s.end, ids(s.nodes), ids(s.roots)]),
    nodes: [...nodes.values()].map(n => [n.event.seq, n.segment.index, n.parent?.event.seq, ids(n.children),
      n.related, n.outcome, n.closure?.seq, n.latest.seq, n.size, n.unread]),
    tiles: [...scene.tiles.keys()],
    frames: scene.frames.map(f => f.segment.index),
    edges: scene.edges.map(e => [e.kind, e.from.node.event.seq, e.to.node.event.seq]),
  };
}

test('a late adopted decision owns its merge and cannot move an earlier method across stages', () => {
  const [start, problem, method, result] = fixture('demo/method.ndjson');
  assert.ok(method.type === 'method' && result.type === 'progress');
  const main = { ...result, parent_id: undefined, outcome: undefined };
  for (const attached of [true, false]) {
    const events: StoredEvent[] = [
      start, problem, { ...method, subtopic: 'Beta', parent_id: attached ? 'p1' : undefined },
      { ...main, subtopic: 'Gamma' },
      { ...result, event_id: 'choice', type: 'decision', outcome: 'adopted', seq: 5, base_version: 4 },
      { ...main, event_id: 'next', subtopic: 'Delta', seq: 6, base_version: 5 },
    ];
    const plan = createReplayPlan(events, 0, false);
    for (const cursor of [4, 5, 6, 5, 4]) {
      const { tree, scene } = plan.at(cursor);
      const prefix = buildTree(events.slice(0, cursor));
      assert.deepEqual(topology(tree, scene), topology(prefix, layoutTree(prefix)));
      assert.equal(tree.nodes.get('m1')!.outcome, undefined);
      assert.equal(tree.nodes.get('m1')!.segment.name, attached ? start.subtopic : 'Beta');
      assert.deepEqual(links(scene, 'merge'), cursor === 6 ? [[5, 6]] : []);
      assert.ok(links(scene, 'spine').some(([from, to]) => from === (attached ? 2 : 3) && to === 4));
    }
  }
});

test('回放逐帧往返与独立构建的历史前缀一致，晚到的分支延长原阶段', () => {
  const store = (rows: ReportEvent[]) => rows.map((e, i) => ({ ...e, seq: i + 1, received_at: new Date(i).toISOString() }));
  const method = fixture('demo/method.ndjson');
  assert.throws(() => createReplayPlan(method.slice(1), 0, false), /Non-contiguous/);
  const update = method[3];
  assert.ok(update.type === 'progress');
  const late = store([
    ...method.slice(0, 3), ...method.slice(4),
    { ...update, event_id: 'next', subtopic: 'Rollout', parent_id: undefined, outcome: undefined },
    { ...update, event_id: 'retry', subagent: 'qa', parent_id: 'm1', outcome: undefined },
    { ...update, event_id: 'recheck', subagent: 'qa', parent_id: 'fix', outcome: undefined },
  ]);
  for (const reports of [sample, method, fixture('tests/fixtures/legacy.ndjson'), store(noiseEvents('noise')),
    store(interleaved), late]) {
    for (const narrow of [true, false]) {
      const plan = createReplayPlan(reports, 5, narrow);
      for (const { seq } of [...reports, ...reports.toReversed()]) {
        const prefix = buildTree(reports.slice(0, seq), Math.min(seq, 5));
        const { tree, scene } = plan.at(seq);
        assert.deepEqual(topology(tree, scene), topology(prefix, layoutTree(prefix, new Set(), narrow)));
        checkLayout(scene, true);
      }
    }
  }
  const plan = createReplayPlan(late, 0, false);
  const methodAt = (k: number) => plan.at(k).tree.nodes.get('m1')!;
  const tile = plan.at(3).scene.tiles.get('m1')!;
  const { x, y } = tile;
  assert.equal(methodAt(5).outcome, undefined);
  assert.equal(methodAt(6).outcome, 'dropped');
  assert.deepEqual(links(plan.at(7).scene, 'merge'), [[6, 7]]);
  assert.equal(methodAt(8).outcome, undefined);
  assert.deepEqual(links(plan.at(9).scene, 'merge'), []);
  assert.deepEqual(links(plan.at(9).scene, 'spine'), [[1, 2], [2, 7]]);
  assert.equal(plan.at(9).scene.tiles.get('m1'), tile);
  assert.deepEqual([tile.x, tile.y], [x, y]);
  assert.equal(methodAt(7).outcome, 'dropped');
});
