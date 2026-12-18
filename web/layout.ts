import type { EventTree, ProgressCluster, Segment, TreeNode } from './tree.js';

export type Box = { x: number; y: number; width: number; height: number };
export type Tile = Box & { node: TreeNode };
export type Frame = Box & { segment: Segment };
export type Edge = {
  from: Tile; to: Tile; kind: 'spine' | 'fork' | 'step' | 'merge';
  via?: number; exit?: number; inlet?: number;
};

const desktop = { width: 178, height: 152, gap: 34, fork: 62, rowGap: 64, pad: 26, head: 54, foot: 24, gutter: 20 };
const compact = { width: 114, height: 114, gap: 14, fork: 28, rowGap: 40, pad: 10, head: 48, foot: 14, gutter: 10 };

// A stage owns one horizontal interval from its root to its widest branch.
type Stage = { tracks: Track[]; index: number; right: number };
type Track = { tile: Tile; parent?: Track; stage: Stage; lanes: number; cursor: number; merge?: Track };
type Delayed = { edge: Edge; from: Stage; to: Stage };

function fansOut(parent: Tile, child: Tile) {
  return parent.node.children.length > 1 || parent.y !== child.y;
}

// Only late merges span other stages. Route around intervening content and
// reuse each lane as soon as its previous horizontal interval has ended.
function routeDelayed(delayed: Delayed[], stages: Stage[], center: number, narrow: boolean) {
  const { height, rowGap, head, foot } = narrow ? compact : desktop;
  const laneEnds = new Map<number, number>();
  const step = narrow ? 8 : 12;
  let top = 0, bottom = 0;
  for (const { edge, from, to } of delayed) {
    let lanes = 1;
    for (let j = from.index + 1; j < to.index; j++) lanes = Math.max(lanes, stages[j].tracks[0].lanes);
    const side = edge.from.y <= center ? -1 : 1;
    const clearance = (lanes - 1) * (height + rowGap) / 2 + (side < 0 ? head : height + foot);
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

export function layoutTree(tree: EventTree, folded: ReadonlySet<string> = new Set(), narrow = false,
    anchor?: Tile, clusters?: ReadonlyMap<string, ProgressCluster>) {
  const { width, height, gap, fork, rowGap, pad, head, foot, gutter } = narrow ? compact : desktop;
  const pitch = height + rowGap;
  const tiles = new Map<string, Tile>();
  const frames: Frame[] = [];
  const edges: Edge[] = [];
  const bounds = { x: 0, y: 0, width: 0, height: 0 };
  const tracks = new Map<TreeNode, Track>();
  const stages: Stage[] = [];
  for (const node of tree.nodes.values()) {
    // A collapsed run occupies the first update's slot. Its siblings are
    // omitted before routing so edges, frames and the minimap agree.
    const cluster = clusters?.get(node.event.event_id);
    const collapsed = cluster && !cluster.expanded;
    if (collapsed && cluster.first !== node.event.event_id) continue;
    const parent = node.parent && tracks.get(node.parent);
    if (node.parent && (!parent || folded.has(node.parent.event.event_id))) continue;
    const tile = { node, x: 0, y: 0, width, height };
    if (collapsed) tile.height = narrow ? 108 : 132;
    const stage: Stage = parent?.stage ?? { tracks: [], index: stages.length, right: 0 };
    if (!parent) stages.push(stage);
    const track = { tile, parent, stage, lanes: 0, cursor: 0 };
    stage.tracks.push(track);
    tracks.set(node, track);
    tiles.set(node.event.event_id, tile);
  }
  if (!tiles.size) return { tiles, frames, edges, bounds };

  // Size subtrees bottom-up. Each visible leaf reserves one lane, so a
  // single-child chain stays horizontal regardless of its depth.
  const ordered = Array.from(tracks.values());
  let rows = 1;
  let downstream: Track | undefined;
  for (let i = ordered.length - 1; i >= 0; i--) {
    const t = ordered[i];
    t.lanes ||= 1;
    if (!t.parent) {
      downstream = t;
      rows = Math.max(rows, t.lanes);
      continue;
    }
    t.parent.lanes += t.lanes;
    const { node } = t.tile;
    if (!node.children.length && node.outcome === 'adopted') t.merge = downstream;
  }

  // Each stage starts beyond the previous interval and can reuse the full
  // centered band, even when some of its descendants arrive much later.
  const center = head + (rows - 1) * pitch / 2;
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
    root.tile.y = center + (height - root.tile.height) / 2;
    root.cursor = center - (root.lanes - 1) * pitch / 2;
    for (const track of stage.tracks) {
      const { tile, parent, lanes, merge } = track;
      if (parent) {
        track.cursor = parent.cursor;
        parent.cursor += lanes * pitch;
        tile.y = track.cursor + (lanes - 1) * pitch / 2;
        const branch = fansOut(parent.tile, tile);
        tile.x = parent.tile.x + width + (branch ? fork : gap);
        edges.push({ from: parent.tile, to: tile, kind: branch ? 'fork' : 'step' });
      }
      stage.right = Math.max(stage.right, tile.x + width);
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

    // An unfinished or entirely dropped group still needs its main route.
    // Run it above the lanes to avoid crossing the middle child of an odd fan.
    const next = stages[i + 1]?.tracks[0];
    if (next && !stage.tracks.some(t => t.merge === next)) {
      const edge: Edge = { from: root.tile, to: next.tile, kind: 'spine' };
      if (stage.tracks.length > 1) {
        edge.via = center - (root.lanes - 1) * pitch / 2 - rowGap / 4;
      }
      edges.push(edge);
      spineTargets.add(next.tile);
    }
  }

  const { top, bottom } = routeDelayed(delayed, stages, center, narrow);
  for (const [target, group] of incoming) assignInlets(group, center, spineTargets.has(target));
  bounds.height = Math.max(head + (rows - 1) * pitch + height + foot, bottom) - top;
  // Folding changes lane counts and thus the spine's height. Keep the
  // clicked tile in world space rather than panning the camera to compensate.
  const current = anchor && tiles.get(anchor.node.event.event_id);
  const shift = anchor && current ? anchor.y - current.y : -top;
  bounds.y = top + shift;
  if (shift) {
    for (const tile of tiles.values()) tile.y += shift;
    for (const frame of frames) frame.y += shift;
    for (const edge of edges) if (edge.via !== undefined) edge.via += shift;
  }
  return { tiles, frames, edges, bounds };
}

export function curve({ from, to, kind, via, inlet = .5, exit }: Edge) {
  const x = from.x + from.width, y = from.y + from.height / 2;
  const end = to.x, target = to.y + to.height * inlet;
  const path = `M ${x} ${y}`;
  const { gap, fork } = from.width === desktop.width ? desktop : compact;
  if (via !== undefined) {
    // A single pending child starts just one step away.
    const bend = gap / 2;
    const turn = exit ?? x;
    return path + (turn > x ? ` H ${turn}` : '') +
      ` C ${turn + bend} ${y}, ${turn + bend} ${via}, ${turn + gap} ${via} H ${end - gap}` +
      ` C ${end - bend} ${via}, ${end - bend} ${target}, ${end} ${target}`;
  }
  if (kind === 'step' || kind === 'spine') return path + ` H ${end}`;

  // Turn beside the source on fan-out and beside the destination on fan-in.
  // Short lanes run horizontally through their own spare space.
  const span = Math.min(fork, end - x);
  const left = kind === 'fork' ? x : end - span;
  const mid = left + span / 2;
  const right = left + span;
  return path + (left > x ? ` H ${left}` : '') +
    ` C ${mid} ${y}, ${mid} ${target}, ${right} ${target}` + (right < end ? ` H ${end}` : '');
}
