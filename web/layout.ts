import type { EventTree, Segment, TreeNode } from './tree.js';

export type Box = { x: number; y: number; width: number; height: number };
export type Tile = Box & { node: TreeNode };
export type Frame = Box & { segment: Segment };
export type Edge = { from: Tile; to: Tile; kind: 'spine' | 'fork' | 'step' | 'merge'; via?: number; inlet?: number };

const desktop = { width: 178, height: 152, gap: 34, fork: 62, rowGap: 64, pad: 26, head: 78, foot: 38, gutter: 20 };
const compact = { width: 114, height: 114, gap: 14, fork: 28, rowGap: 40, pad: 10, head: 58, foot: 20, gutter: 10 };

// A stage comprises a spine node and its visible descendants. Its lanes
// survive topic boundaries; the frames determine horizontal placement only.
type Stage = { tracks: Track[]; interleaved: boolean };
type Track = { tile: Tile; parent?: Track; stage: Stage; lanes: number; cursor: number; merge?: Tile };

function fansOut(parent: Tile, child: Tile) {
  return parent.node.children.length > 1 || parent.y !== child.y;
}

export function layoutTree(tree: EventTree, folded: ReadonlySet<string> = new Set(), narrow = false) {
  const { width, height, gap, fork, rowGap, pad, head, foot, gutter } = narrow ? compact : desktop;
  const pitch = height + rowGap;
  const tiles = new Map<string, Tile>();
  const frames: Frame[] = [];
  const edges: Edge[] = [];
  const bounds = { x: 0, y: 0, width: 0, height: 0 };
  const tracks = new Map<TreeNode, Track>();
  const stages: Stage[] = [];
  for (const node of tree.nodes.values()) {
    const parent = node.parent && tracks.get(node.parent);
    if (node.parent && (!parent || folded.has(node.parent.event.event_id))) continue;
    const tile = { node, x: 0, y: 0, width, height };
    const stage: Stage = parent?.stage ?? { tracks: [], interleaved: false };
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
  let downstream: Tile | undefined;
  for (let i = ordered.length - 1; i >= 0; i--) {
    const t = ordered[i];
    t.lanes ||= 1;
    if (!t.parent) {
      downstream = t.tile;
      continue;
    }
    t.parent.lanes += t.lanes;
    const { node } = t.tile;
    if (!node.children.length && node.outcome === 'adopted') t.merge = downstream;
  }

  // Most stages reuse the same centered band. A late report on an older
  // stage may span unrelated spine nodes. Give its lanes a separate band.
  let rows = 1;
  for (const [i, stage] of stages.entries()) {
    const next = stages[i + 1]?.tracks[0].tile;
    stage.interleaved = !!next && stage.tracks.at(-1)!.tile.node.event.seq > next.node.event.seq;
    if (!stage.interleaved) rows = Math.max(rows, stage.tracks[0].lanes);
  }

  const center = head + (rows - 1) * pitch / 2;
  const topics = new Map<Segment, Track[]>();
  const incoming = new Map<Tile, Edge[]>();
  for (const [i, stage] of stages.entries()) {
    const root = stage.tracks[0];
    root.tile.y = center;
    root.cursor = center - (root.lanes - 1) * pitch / 2;
    if (stage.interleaved) {
      root.cursor = head + rows * pitch;
      rows += root.lanes;
    }
    for (const track of stage.tracks) {
      const { tile, parent, lanes, merge } = track;
      const { segment } = tile.node;
      if (!topics.has(segment)) topics.set(segment, []);
      topics.get(segment)!.push(track);
      if (parent) {
        track.cursor = parent.cursor;
        parent.cursor += lanes * pitch;
        tile.y = track.cursor + (lanes - 1) * pitch / 2;
        edges.push({ from: parent.tile, to: tile, kind: fansOut(parent.tile, tile) ? 'fork' : 'step' });
      }
      if (merge) {
        const edge: Edge = { from: tile, to: merge, kind: 'merge' };
        edges.push(edge);
        if (!incoming.has(merge)) incoming.set(merge, []);
        incoming.get(merge)!.push(edge);
      }
    }

    // An unfinished or entirely dropped group still needs its main route.
    // Run it above the lanes to avoid crossing the middle child of an odd fan.
    const next = stages[i + 1]?.tracks[0].tile;
    if (next && !stage.tracks.some(t => t.merge === next)) {
      const edge: Edge = { from: root.tile, to: next, kind: 'spine' };
      if (!stage.interleaved && stage.tracks.length > 1) {
        edge.via = center - (root.lanes - 1) * pitch / 2 - rowGap / 4;
      }
      edges.push(edge);
    }
  }

  // Leave each accepted path its own arrowhead on the left of the summary.
  for (const group of incoming.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => a.from.y - b.from.y);
    group.forEach((edge, i) => { edge.inlet = (i + 1) / (group.length + 1); });
  }

  // Within each topic place every stage after the widest preceding branch.
  // Siblings in one topic share their parent's right edge as an origin.
  bounds.height = head + (rows - 1) * pitch + height + foot;
  for (const segment of tree.segments) {
    const group = topics.get(segment);
    if (!group) continue;
    const x = bounds.width + (frames.length ? gutter : 0);
    let start = x + pad;
    let right = start;
    let previous: Stage | undefined;
    for (const { stage, parent, tile } of group) {
      if (previous && previous !== stage) start = right + (previous.tracks.length > 1 ? fork : gap);
      tile.x = parent ? Math.max(start, parent.tile.x + width + (fansOut(parent.tile, tile) ? fork : gap)) : start;
      right = Math.max(right, tile.x + width);
      previous = stage;
    }
    bounds.width = right + pad;
    frames.push({ segment, x, y: 0, width: bounds.width - x, height: bounds.height });
  }
  return { tiles, frames, edges, bounds };
}

export function curve({ from, to, kind, via, inlet = .5 }: Edge) {
  const x = from.x + from.width, y = from.y + from.height / 2;
  const end = to.x, target = to.y + to.height * inlet;
  const path = `M ${x} ${y}`;
  const { gap, fork } = from.width === desktop.width ? desktop : compact;
  if (via !== undefined) {
    // A single pending child starts just one step away.
    const bend = gap / 2;
    return path + ` C ${x + bend} ${y}, ${x + bend} ${via}, ${x + gap} ${via} H ${end - gap}` +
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
