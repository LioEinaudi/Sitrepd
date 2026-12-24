import { replayTree, type EventTree, type Segment, type TreeNode } from './tree.js';
import { projectTree, type ProjectedTree, type ProjectionOptions } from './projection.js';
import type { StoredEvent } from './types.js';

export type Box = { x: number; y: number; width: number; height: number };
export type Tile = Box & { id: string; node: TreeNode; junction: boolean };
export type Frame = Box & { segment: Segment };
export type Edge = {
  from: Tile; to: Tile; kind: 'spine' | 'fork' | 'step' | 'merge';
  via?: number; exit?: number; inlet?: number;
};

const desktop = { width: 178, height: 152, gap: 34, fork: 62, rowGap: 64, pad: 26, head: 54, foot: 24, gutter: 20 };
const compact = { width: 114, height: 114, gap: 14, fork: 28, rowGap: 40, pad: 10, head: 48, foot: 14, gutter: 10 };

// A stage owns one horizontal interval from its root to its widest branch.
type Stage = { tracks: Track[]; index: number; right: number; top: number; bottom: number };
type Track = { tile: Tile; parent?: Track; stage: Stage; lanes: number; cursor: number; merge?: Track };
type Delayed = { edge: Edge; from: Stage; to: Stage };

function fansOut(parent: Tile, child: Tile) {
  return parent.junction || parent.node.children.length > 1 || parent.y !== child.y;
}

// Only late merges span other stages. Route around intervening content and
// reuse each lane as soon as its previous horizontal interval has ended.
function routeDelayed(delayed: Delayed[], stages: Stage[], center: number, narrow: boolean) {
  const { height, head, foot } = narrow ? compact : desktop;
  const laneEnds = new Map<number, number>();
  const step = narrow ? 8 : 12;
  let top = Infinity, bottom = -Infinity;
  for (const { edge, from, to } of delayed) {
    const side = edge.from.y <= center ? -1 : 1;
    let offset = 0;
    for (let j = from.index + 1; j < to.index; j++) {
      const stage = stages[j];
      offset = Math.max(offset, side < 0 ? center - stage.top : stage.bottom - center);
    }
    const clearance = offset + (side < 0 ? head : height + foot);
    let lane = side * (Math.ceil(clearance / step) + 1);
    while ((laneEnds.get(lane) ?? 0) > from.right) lane += side;
    laneEnds.set(lane, edge.to.x);
    edge.exit = from.right;
    edge.via = center + lane * step;
    top = Math.min(top, edge.via - 4);
    bottom = Math.max(bottom, edge.via + 4);
  }
  return { top, bottom };
}

// Reserve the middle arrowhead for a direct spine where one exists.
function assignInlets(group: Edge[], center: number, spine: boolean) {
  const y = (e: Edge) => e.via ?? e.from.y;
  group.sort((a, b) => y(a) - y(b));
  if (spine) {
    const above = group.filter(e => y(e) < center).length;
    group.forEach((edge, i) => {
      edge.inlet = i < above ? .5 * (i + 1) / (above + 1) : .5 + .5 * (i - above + 1) / (group.length - above + 1);
    });
  } else if (group.length > 1) {
    group.forEach((edge, i) => { edge.inlet = (i + 1) / (group.length + 1); });
  }
}

export function layoutTree(tree: EventTree | ProjectedTree, folded: ReadonlySet<string> = new Set(),
    narrow = false, anchor?: Pick<Tile, 'id' | 'x' | 'y'>) {
  const projection = 'items' in tree ? tree : projectTree(tree, { compactMode: 'full', foldedBranchIds: folded });
  return placeTree(projection, narrow, anchor);
}

// Slots are indexed by raw receipt sequence. Even a masked fork can use its
// reserved lane to route edges, without ever appearing in the tile map.
function workspace(nodes: Iterable<TreeNode>, narrow: boolean) {
  const { width, height } = narrow ? compact : desktop;
  const slots: Track[] = [];
  const stages: Stage[] = [];
  for (const node of nodes) {
    const tile = { id: node.event.event_id, node, x: 0, y: 0, width, height, junction: false };
    const stage: Stage = { tracks: [], index: 0, right: 0, top: 0, bottom: 0 };
    slots[node.event.seq] = { tile, stage, lanes: 0, cursor: 0 };
    if (!node.parent) stages[node.event.seq] = stage;
  }
  return { slots, stages };
}

type Workspace = ReturnType<typeof workspace>;
type Scene = { tiles: Map<string, Tile>; frames: Frame[]; edges: Edge[]; bounds: Box };

function emptyScene(): Scene {
  return { tiles: new Map(), frames: [], edges: [], bounds: { x: 0, y: 0, width: 0, height: 0 } };
}

function placeTree(projection: ProjectedTree, narrow: boolean, anchor?: Pick<Tile, 'id' | 'x' | 'y'>,
    reserve?: Workspace, spineAt?: Uint32Array) {
  const { height, rowGap, head } = narrow ? compact : desktop;
  const pitch = height + rowGap;
  const work = reserve ?? workspace(projection.items.map(item => item.source), narrow);
  const { slots } = work;
  // A promoted descendant occupies the original root's spine slot.
  for (const item of projection.roots) work.stages[item.root.event.seq] ??= slots[item.source.event.seq].stage;
  let rows = 1;
  for (let i = projection.items.length - 1; i >= 0; i--) {
    const item = projection.items[i];
    const t = slots[item.source.event.seq];
    t.lanes ||= 1;
    if (item.parent) slots[item.parent.source.event.seq].lanes += t.lanes;
    else rows = Math.max(rows, t.lanes);
  }
  const center = head + (rows - 1) * pitch / 2;
  // Assign in canonical sibling order, even if the first surviving receipt
  // of an earlier lane arrived after a sibling.
  for (const item of projection.items) {
    const t = slots[item.source.event.seq];
    if (!item.parent) t.cursor = center - (t.lanes - 1) * pitch / 2;
    t.tile.y = t.cursor + (t.lanes - 1) * pitch / 2;
    for (const child of item.children) {
      const next = slots[child.source.event.seq];
      next.cursor = t.cursor;
      t.cursor += next.lanes * pitch;
    }
  }
  const scene = emptyScene();
  connect(projection, work, scene, narrow, center, spineAt);
  const current = anchor && scene.tiles.get(anchor.id);
  const dx = anchor && current ? anchor.x - current.x : 0;
  if (dx) {
    scene.bounds.x += dx;
    for (const { source } of projection.items) slots[source.event.seq].tile.x += dx;
    for (const frame of scene.frames) frame.x += dx;
    for (const edge of scene.edges) if (edge.exit !== undefined) edge.exit += dx;
  }
  const shift = anchor && current ? anchor.y - current.y : -scene.bounds.y;
  if (shift) {
    scene.bounds.y += shift;
    for (const { source } of projection.items) slots[source.event.seq].tile.y += shift;
    for (const frame of scene.frames) frame.y += shift;
    for (const edge of scene.edges) if (edge.via !== undefined) edge.via += shift;
  }
  return scene;
}

// Live placement and sparse replay share the same routing. Replay reuses
// the horizon's vertical reservations and only packs active horizontal slots.
function connect(projection: ProjectedTree, work: Workspace, scene: Scene, narrow: boolean,
    center: number, spineAt?: Uint32Array) {
  const { width, height, gap, fork, rowGap, pad, head, foot, gutter } = narrow ? compact : desktop;
  const { tiles, frames, edges, bounds } = scene;
  const { slots } = work;
  tiles.clear();
  frames.length = edges.length = 0;
  bounds.width = bounds.height = bounds.y = 0;
  if (!projection.items.length) return;
  const stages = projection.roots.map((item, index) => {
    const stage = work.stages[item.root.event.seq];
    stage.index = index;
    stage.top = Infinity;
    stage.bottom = -Infinity;
    stage.tracks.length = stage.right = 0;
    return stage;
  });
  for (const item of projection.items) {
    const t = slots[item.source.event.seq];
    t.stage = work.stages[item.root.event.seq];
    t.parent = item.parent && slots[item.parent.source.event.seq];
    t.stage.tracks.push(t);
    t.tile.id = item.id;
    t.tile.junction = item.type === 'junction';
    t.tile.width = t.tile.junction ? 0 : width;
    if (!t.tile.junction) tiles.set(item.id, t.tile);
    t.merge = undefined;
  }
  // Late branch receipts merge to the next *original* surviving root slot.
  let nextRoot = projection.roots.length;
  for (let i = projection.items.length - 1; i >= 0; i--) {
    const { source: node, type } = projection.items[i];
    while (nextRoot && projection.roots[nextRoot - 1].root.event.seq > node.event.seq) nextRoot--;
    const downstream = stages[nextRoot]?.tracks[0];
    if (type === 'event' && node.parent && node.outcome === 'adopted' && downstream &&
        (!node.children.length || (spineAt && node.children[0].event.seq > downstream.tile.node.event.seq))) {
      slots[node.event.seq].merge = downstream;
    }
  }

  let min = Infinity, max = -Infinity;
  const delayed: Delayed[] = [];
  const incoming = new Map<Tile, Edge[]>();
  const spineTargets = new Set<Tile>();
  for (const [i, stage] of stages.entries()) {
    const root = stage.tracks[0];
    const { segment } = root.tile.node;
    let frame = frames.at(-1);
    if (frame?.segment !== segment) {
      const x = bounds.width + (frames.length ? gutter : 0);
      frame = { segment, x, y: center - head, width: 0, height: head + height + foot };
      frames.push(frame);
      root.tile.x = x + pad;
    } else {
      const previous = stages[i - 1];
      root.tile.x = previous.right + (previous.tracks.length > 1 ? fork : gap);
    }
    for (const track of stage.tracks) {
      const { tile, parent, merge } = track;
      if (parent) {
        const branch = fansOut(parent.tile, tile);
        tile.x = parent.tile.x + parent.tile.width + (branch ? fork : gap);
        edges.push({ from: parent.tile, to: tile, kind: branch ? 'fork' : 'step' });
      }
      stage.right = Math.max(stage.right, tile.x + tile.width);
      // Promoted roots in sparse replay can be above or below the spine.
      stage.top = Math.min(stage.top, tile.y);
      stage.bottom = Math.max(stage.bottom, tile.y);
      const bottom = Math.max(frame.y + frame.height, tile.y + tile.height + foot);
      frame.y = Math.min(frame.y, tile.y - head);
      frame.height = bottom - frame.y;
      if (merge) {
        const edge: Edge = { from: tile, to: merge.tile, kind: 'merge' };
        edges.push(edge);
        if (merge.stage.index > i + 1) delayed.push({ edge, from: stage, to: merge.stage });
        if (!incoming.has(merge.tile)) incoming.set(merge.tile, []);
        incoming.get(merge.tile)!.push(edge);
      }
    }
    bounds.width = stage.right + pad;
    frame.width = bounds.width - frame.x;
    min = Math.min(min, frame.y);
    max = Math.max(max, frame.y + frame.height);

    // An unfinished or entirely dropped group still needs its main route.
    // Run it above the lanes to avoid crossing the middle child of an odd fan.
    const next = stages[i + 1]?.tracks[0];
    if (next) {
      // Only merges to the immediately following root replace its spine.
      // It reappears after the last of those sources gains a child.
      let start = next.tile.node.event.seq;
      for (const t of stage.tracks) {
        if (t.merge === next) start = Math.max(start, t.tile.node.children[0]?.event.seq ?? Infinity);
      }
      if (start === Infinity) continue;
      if (spineAt) spineAt[next.tile.node.event.seq] = start;
      const edge: Edge = { from: root.tile, to: next.tile, kind: 'spine' };
      if (stage.tracks.length > 1) {
        edge.via = stage.top - rowGap / 4;
      }
      edges.push(edge);
      spineTargets.add(next.tile);
    }
  }

  const { top, bottom } = routeDelayed(delayed, stages, center, narrow);
  for (const [target, group] of incoming) {
    // A routing junction has a single invisible point for both directions.
    if (!target.junction) assignInlets(group, target.y, spineTargets.has(target));
  }
  bounds.y = Math.min(min, top);
  bounds.height = Math.max(max, bottom) - bounds.y;
}

function reserveScene(tree: EventTree, narrow: boolean) {
  const { pad, head, foot, rowGap } = narrow ? compact : desktop;
  const spineAt = new Uint32Array(tree.nodes.size + 1);
  const work = workspace(tree.nodes.values(), narrow);
  const plan = placeTree(projectTree(tree, { compactMode: 'full' }), narrow, undefined, work, spineAt);
  const center = work.slots[1].tile.y;
  const sparse = emptyScene();
  let sparseWork: Workspace | undefined;
  const ordered = Array.from(plan.tiles.values());
  const root = new Uint32Array(tree.nodes.size + 1);
  const top = new Float64Array(root.length);
  for (const { node } of ordered) {
    root[node.event.seq] = node.parent ? root[node.parent.event.seq] : node.event.seq;
  }
  const { tiles, bounds } = plan;
  const frames: Frame[] = [], edges: Edge[] = [];
  const scene = { tiles, bounds, frames, edges };

  let active = ordered.length;
  return (cursor: number, projection?: ProjectedTree) => {
    if (projection) {
      sparseWork ??= {
        slots: work.slots.map(t => ({ ...t, tile: { ...t.tile } })),
        stages: work.stages.map(() => ({ tracks: [], index: 0, right: 0, top: 0, bottom: 0 })),
      };
      connect(projection, sparseWork, sparse, narrow, center);
      return sparse;
    }
    // Fast path for Full without a mask. Its horizon slots stay independent.
    while (active > cursor) tiles.delete(ordered[--active].node.event.event_id);
    while (active < cursor) {
      const tile = ordered[active++];
      tiles.set(tile.node.event.event_id, tile);
    }

    // A late report can extend a previously visited frame. Keep placement
    // fixed but derive its extents solely from currently revealed tiles.
    let min = Infinity, max = -Infinity;
    bounds.width = 0;
    frames.length = tree.segments.length;
    for (let i = 0; i < cursor; i++) {
      const tile = ordered[i];
      const { node } = tile, { segment } = node;
      const first = node === segment.nodes[0];
      const frame = frames[segment.index] = plan.frames[segment.index];
      const right = tile.x + tile.width + pad;
      const bottom = tile.y + tile.height + foot;
      const end = first ? bottom : Math.max(bottom, frame.y + frame.height);
      frame.width = Math.max(first ? 0 : frame.width, right - frame.x);
      frame.y = first ? tile.y - head : Math.min(tile.y - head, frame.y);
      frame.height = end - frame.y;
      min = Math.min(min, frame.y);
      max = Math.max(max, bottom);
      bounds.width = Math.max(bounds.width, right);
      const group = root[node.event.seq];
      top[group] = node.parent ? Math.min(top[group], tile.y) : tile.y;
    }

    let count = 0;
    for (const edge of plan.edges) {
      const target = edge.to.node.event.seq;
      if (target > cursor) continue;
      const source = edge.from.node;
      if (edge.kind === 'spine') {
        if (spineAt[target] > cursor) continue;
        edge.via = source.children.length ? top[source.event.seq] - rowGap / 4 : undefined;
      } else if (edge.kind === 'merge') {
        if (source.outcome !== 'adopted' || source.children.length) continue;
      } else {
        edge.kind = source.children.length > 1 ? 'fork' : 'step';
      }
      if (edge.via !== undefined) {
        min = Math.min(min, edge.via - 4);
        max = Math.max(max, edge.via + 4);
      }
      edges[count++] = edge;
    }
    edges.length = count;
    bounds.y = min;
    bounds.height = max - min;
    return scene;
  };
}

// The returned tree and scene are borrowed until the next call to at().
export function createReplayPlan(events: StoredEvent[], read: number, narrow: boolean) {
  let through = events.length;
  let index = replayTree(events, read, through);
  const changes: number[] = [];
  for (const node of index.tree.nodes.values()) {
    if (node.related) changes.push(node.parent!.closure!.seq);
  }
  let render: ReturnType<typeof reserveScene> | undefined;
  return {
    at(cursor: number, options: ProjectionOptions = {}) {
      if (!Number.isInteger(cursor) || cursor < 1 || cursor > events.length) throw new RangeError('Invalid replay cursor');
      if (changes.some(seq => (seq <= cursor) !== (seq <= through))) {
        through = cursor;
        index = replayTree(events, read, through);
        render = undefined;
      }
      render ??= reserveScene(index.tree, narrow);
      index.reveal(cursor);
      const sparse = options.compactMode === 'compact' || options.visibleNodeKinds || options.foldedBranchIds?.size;
      const projection = sparse ? projectTree(index.tree, {
        compactMode: 'full', ...options, seen: read, replayHorizon: cursor,
      }) : undefined;
      return { tree: index.tree, scene: render(cursor, projection), projection };
    },
  };
}

export function curve({ from, to, kind, via, inlet = .5, exit }: Edge) {
  const x = from.x + from.width, y = from.y + from.height / 2;
  const end = to.x, target = to.y + to.height * inlet;
  const path = `M ${x} ${y}`;
  const { gap, fork } = from.height === desktop.height ? desktop : compact;
  if (via !== undefined) {
    // A single pending child starts just one step away.
    const bend = gap / 2;
    const turn = exit ?? x;
    return path + (turn > x ? ` H ${turn}` : '') +
      ` C ${turn + bend} ${y}, ${turn + bend} ${via}, ${turn + gap} ${via} H ${end - gap}` +
      ` C ${end - bend} ${via}, ${end - bend} ${target}, ${end} ${target}`;
  }
  if ((kind === 'step' || kind === 'spine') && y === target) return path + ` H ${end}`;

  // Turn beside the source on fan-out and beside the destination on fan-in.
  // Short lanes run horizontally through their own spare space.
  const span = Math.min(fork, end - x);
  const left = kind === 'merge' ? end - span : x;
  const mid = left + span / 2;
  const right = left + span;
  return path + (left > x ? ` H ${left}` : '') +
    ` C ${mid} ${y}, ${mid} ${target}, ${right} ${target}` + (right < end ? ` H ${end}` : '');
}
