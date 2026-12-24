import type { TaskSummary } from './types.js';
import { t } from './i18n.js';
import type { Box, Tile, layoutTree } from './layout.js';
import type { ProjectedTree } from './projection.js';
import type { View } from './camera.js';
import { button, el, icon, statuses, time } from './ui.js';

export type ProjectTile = Box & { task: TaskSummary; depth: number; column: number };
export type ProjectEdge = { from: ProjectTile; to: ProjectTile; explicit: boolean; recovery: boolean };
export type ProjectSlot = Box & { origin: { x: number; y: number } };
const desktop = { width: 320, height: 216, gap: 48, rowGap: 74, pad: 32, header: 56, minBody: 152, inset: 10 };
const compact = { width: 228, height: 170, gap: 28, rowGap: 36, pad: 20, header: 48, minBody: 114, inset: 6 };
export const projectMetrics = (narrow: boolean) => narrow ? compact : desktop;
export const deadEnd = ({ task }: ProjectTile) => task.status === 'cancelled' || task.status === 'failed';

export function projectTone(status: TaskSummary['status']) {
  return status === 'running' ? 'progress' : status === 'waiting' ? 'ask' : status;
}

function compareTime(a: string, b: string) {
  if (a === b) return 0;
  return Date.parse(a) - Date.parse(b) || (a < b ? -1 : 1);
}

function moreRecent(a: TaskSummary, b: TaskSummary) {
  const order = compareTime(a.updated_at, b.updated_at) || compareTime(a.started_at, b.started_at);
  return order ? order > 0 : a.task_id < b.task_id;
}

export function layoutProject(tasks: readonly TaskSummary[], narrow = false) {
  const { width, height, gap, rowGap } = projectMetrics(narrow);
  const tiles = new Map<string, ProjectTile>();
  const edges: ProjectEdge[] = [];
  const roots: ProjectTile[] = [];
  const branches = new Map<ProjectTile, ProjectTile[]>();
  const ancestors = new Map<ProjectTile, ProjectTile>();

  // Index every task before resolving explicit parents, including clock reversals.
  const ordered = [...tasks].sort((a, b) =>
    a.started_at.localeCompare(b.started_at) || a.task_id.localeCompare(b.task_id));
  for (const task of ordered) tiles.set(task.task_id, { task, x: 0, y: 0, width, height, depth: 0, column: 0 });
  let previous: ProjectTile | undefined;
  let latest: ProjectTile | undefined;
  for (const tile of tiles.values()) {
    if (!latest || moreRecent(tile.task, latest.task)) latest = tile;
    const id = tile.task.parent_task;
    const parent = id ? tiles.get(id) : previous;
    // A task has no assigned parent yet, so a cycle can only close at
    // this task. Compress long chains without recursing through the graph.
    let root = parent;
    while (root && ancestors.has(root)) {
      const next = ancestors.get(root)!;
      if (ancestors.has(next)) ancestors.set(root, ancestors.get(next)!);
      root = next;
    }
    if (parent && root && root !== tile && (id || !deadEnd(parent))) {
      ancestors.set(tile, root);
      const siblings = branches.get(parent) ?? [];
      siblings.push(tile);
      branches.set(parent, siblings);
      edges.push({ from: parent, to: tile, explicit: !!id, recovery: !!id && deadEnd(parent) });
    } else roots.push(tile);
    if (!id && !deadEnd(tile)) previous = tile;
  }

  // Keep the continuation on the left. Terminal experiments free their
  // columns for reuse by later rows.
  for (const siblings of branches.values()) siblings.sort((a, b) => +deadEnd(a) - +deadEnd(b));
  const rows: ProjectTile[][] = [];
  let columns = 0;
  for (let row = roots; row.length; row = row.flatMap(tile => branches.get(tile) ?? [])) {
    rows.push(row);
    columns = Math.max(columns, row.length);
  }
  for (const [depth, row] of rows.entries()) {
    let last = -1;
    for (const [i, tile] of row.entries()) {
      const preferred = depth ? tile.column : i;
      last = tile.column = Math.min(columns - row.length + i, Math.max(last + 1, preferred));
      tile.depth = depth;
      tile.x = last * (width + gap);
      tile.y = depth * (height + rowGap);
      for (const child of branches.get(tile) ?? []) child.column = last;
    }
  }
  const bounds = {
    x: 0, y: 0, width: Math.max(0, columns * (width + gap) - gap),
    height: Math.max(0, rows.length * (height + rowGap) - rowGap),
  };
  return { bounds, tiles, edges, rows, latest };
}

export function defaultExpandedTaskId(tasks: readonly TaskSummary[]) {
  let active: TaskSummary | undefined;
  for (const task of tasks) {
    if ((task.status === 'running' || task.status === 'waiting') &&
        (!active || moreRecent(task, active))) active = task;
  }
  return active?.task_id ?? layoutProject(tasks).latest?.task.task_id;
}

type Skeleton = ReturnType<typeof layoutProject>;
export type ProjectLayout = Skeleton & { slots: Map<string, ProjectSlot> };

function withGeometry(skeleton: Skeleton, tiles: Map<string, ProjectTile>, slots: Map<string, ProjectSlot>,
    bounds: Box): ProjectLayout {
  const placed = (tile: ProjectTile) => tiles.get(tile.task.task_id)!;
  const rows = skeleton.rows.map(row => row.map(placed));
  const edges = skeleton.edges.map(edge => ({ ...edge, from: placed(edge.from), to: placed(edge.to) }));
  return { bounds, tiles, slots, rows, edges, latest: skeleton.latest && placed(skeleton.latest) };
}

export function composeProject(skeleton: Skeleton, expandedInputs: ReadonlyMap<string, Box>, narrow = false) {
  const { gap, rowGap, pad, header, minBody } = projectMetrics(narrow);
  const tiles = new Map<string, ProjectTile>();
  const slots = new Map<string, ProjectSlot>();
  let width = 0, y = 0;
  for (const row of skeleton.rows) {
    let right = -gap, rowHeight = 0;
    for (const card of row) {
      const id = card.task.task_id, inner = expandedInputs.get(id);
      const x = Math.max(card.x, right + gap);
      const tile = { ...card, x, y };
      if (inner) {
        tile.width = Math.max(card.width, inner.width) + 2 * pad;
        tile.height = header + 2 * pad + Math.max(minBody, inner.height);
        const origin = { x: x + pad - inner.x, y: y + header + pad - inner.y };
        slots.set(id, { x, y, width: tile.width, height: tile.height, origin });
      }
      tiles.set(id, tile);
      right = x + tile.width;
      rowHeight = Math.max(rowHeight, tile.height);
    }
    width = Math.max(width, right);
    y += rowHeight + rowGap;
  }
  // A non-adjacent link needs a rail outside the intervening rows.
  if (skeleton.edges.some(({ from, to }) => to.depth > from.depth + 1)) width += gap / 2;
  return withGeometry(skeleton, tiles, slots, { x: 0, y: 0, width, height: Math.max(0, y - rowGap) });
}

const mix = (a: number, b: number, u: number) => a + (b - a) * u;

// Only the presented boxes move. The execution scene remains task-local,
// including when a reversal starts from a partially revealed slot.
export function interpolateProject(from: ProjectLayout, to: ProjectLayout, u: number): ProjectLayout {
  if (u >= 1) return to;
  const tiles = new Map<string, ProjectTile>();
  const slots = new Map<string, ProjectSlot>();
  for (const [id, b] of to.tiles) {
    const a = from.tiles.get(id) ?? b;
    const x = mix(a.x, b.x, u), y = mix(a.y, b.y, u);
    const width = mix(a.width, b.width, u), height = mix(a.height, b.height, u);
    tiles.set(id, { ...b, x, y, width, height });
    const before = from.slots.get(id), after = to.slots.get(id);
    if (!before && !after) continue;
    const start = before ?? after!, end = after ?? before!;
    const origin = {
      x: x + mix(start.origin.x - start.x, end.origin.x - end.x, u),
      y: y + mix(start.origin.y - start.y, end.origin.y - end.y, u),
    };
    slots.set(id, { x, y, width, height, origin });
  }
  return withGeometry(to, tiles, slots, {
    x: 0, y: 0, width: mix(from.bounds.width, to.bounds.width, u), height: mix(from.bounds.height, to.bounds.height, u),
  });
}

type SafeArea = { left: number; top: number; right: number; bottom: number };

// Split around each overlay. A covered corner should not hide the rest
// of the row, and a partially visible card must prevent recovery panning.
export function projectSafeRegions(viewport: Box, overlays: readonly SafeArea[]) {
  let regions = [viewport];
  for (const overlay of overlays) {
    regions = regions.flatMap(box => {
      const { x, y } = box, end = x + box.width, base = y + box.height;
      const left = Math.max(x, overlay.left), right = Math.min(end, overlay.right);
      const top = Math.max(y, overlay.top), bottom = Math.min(base, overlay.bottom);
      if (left >= right || top >= bottom) return [box];
      const pieces: Box[] = [];
      const keep = (x0: number, y0: number, x1: number, y1: number) => {
        if (x0 < x1 && y0 < y1) pieces.push({ x: x0, y: y0, width: x1 - x0, height: y1 - y0 });
      };
      keep(x, y, end, top);
      keep(x, bottom, end, base);
      keep(x, top, left, bottom);
      keep(right, top, end, bottom);
      return pieces;
    });
  }
  return regions.sort((a, b) => b.width * b.height - a.width * a.height);
}

export function headerBox(slot: Box, view: View, safe: SafeArea, height: number, placed: readonly Box[] = [],
    pad = 0): Box | undefined {
  const left = view.x + slot.x * view.zoom, right = left + slot.width * view.zoom;
  const top = view.y + slot.y * view.zoom, bottom = top + slot.height * view.zoom;
  const mx = Math.min(48, (right - left) / 2), my = (bottom - top) / 2;
  if (bottom < safe.top + Math.min(36, my) || top > safe.bottom - Math.min(28, my) ||
      right < safe.left + mx || left > safe.right - mx) return;
  const inset = Math.min(pad * view.zoom, Math.max(0, (right - left - 180) / 2));
  const visible = Math.min(safe.right, right - inset) - Math.max(safe.left, left + inset);
  const width = Math.min(safe.right - safe.left, Math.max(180, visible));
  const x = Math.max(safe.left, Math.min(left + inset, right - inset - width, safe.right - width));
  let y = Math.max(safe.top + 4, Math.min(top + 8 * Math.min(1, view.zoom), bottom - height - 6, safe.bottom - height));
  const blockers = placed.filter(box => box.x < x + width && x < box.x + box.width).sort((a, b) => a.y - b.y);
  for (const box of blockers) {
    if (y + height + 4 <= box.y) break;
    y = Math.max(y, box.y + box.height + 4);
  }
  if (y + height <= safe.bottom) return { x, y, width, height };
}

type Point = [number, number];
type Anchor = { tile: Tile; points: Point[] };
export type ProjectReveal = { shell: number; content: number };
export type HandoffAnchors = { entry?: Anchor; exit?: Anchor };
type Scene = ReturnType<typeof layoutTree>;
const clearance = 5;

// Descend to the bottom rail. Each detour follows two sides of the next
// inflated tile. Even the narrow layout leaves 14px between adjacent tiles,
// so the 5px clearance bands cannot overlap.
function descend(points: Point[], obstacles: Box[]) {
  let [x, y] = points.at(-1)!;
  for (const box of obstacles) {
    if (y >= box.y + box.height + clearance || x <= box.x - clearance || x >= box.x + box.width + clearance) continue;
    y = box.y - clearance;
    points.push([x, y]);
    x = x < box.x + box.width / 2 ? box.x - clearance : box.x + box.width + clearance;
    points.push([x, y]);
  }
}

function entryAnchor(tile: Tile, scene: Scene, obstacles: Box[]): Anchor {
  const y = tile.y + tile.height / 2;
  const points: Point[] = [[tile.x, y]];
  // A filtered opening can leave an earlier branch in the way. Approach
  // from below it instead of crossing the branch or its stage title.
  if (obstacles.some(box => box.x < tile.x && y > box.y - clearance && y < box.y + box.height + clearance)) {
    points.push([tile.x - clearance, y]);
    descend(points, obstacles);
    points.push([points.at(-1)![0], scene.bounds.y + scene.bounds.height + clearance]);
    points.reverse();
  }
  return { tile, points };
}

export function handoffAnchors(task: TaskSummary, projection?: ProjectedTree, scene?: Scene): HandoffAnchors {
  if (!projection || !scene?.tiles.size) return {};
  const terminal = task.status !== 'running' && task.status !== 'waiting';
  let first: Tile | undefined, last: Tile | undefined, finish: Tile | undefined;
  let lastRoot = 0, lastSeq = 0;
  for (const item of projection.items) {
    const tile = scene.tiles.get(item.id);
    if (!tile || item.source.outcome === 'dropped') continue;
    const event = item.source.event;
    if (event.type === 'finish') finish = tile;
    if ('subagent' in event && event.subagent) continue;
    const rootSeq = item.root.event.seq;
    const seq = item.type === 'capsule' ? item.lastSeq : event.seq;
    const trunk = !item.source.parent || item === projection.roots[0];
    if (trunk && (!first || event.seq === 1)) first = tile;
    // A late branch of a previous root cannot replace a newer trunk.
    // Adopted work on the current root may close a filtered terminal.
    if (!trunk && (!terminal || (task.status === 'done' && item.source.outcome !== 'adopted'))) continue;
    if (rootSeq > lastRoot || (rootSeq === lastRoot && seq > lastSeq)) {
      last = tile;
      lastRoot = rootSeq;
      lastSeq = seq;
    }
  }
  if (!first && !finish) return {};
  const exit = terminal && finish ? finish : last;
  const obstacles = [...scene.tiles.values()].sort((a, b) => a.y - b.y);
  const entry = first && entryAnchor(first, scene, obstacles);
  if (!exit) return { entry };
  const points: Point[] = [[exit.x + exit.width / 2, exit.y + exit.height]];
  descend(points, obstacles.filter(tile => tile !== exit));
  return { entry, exit: { tile: exit, points } };
}

function roundedPath(points: Point[], start: 'M' | 'L') {
  let path = start + ' ' + points[0].join(' ');
  for (let i = 1; i < points.length - 1; i++) {
    const [x, y] = points[i];
    const [px, py] = points[i - 1], [nx, ny] = points[i + 1];
    const radius = Math.min(clearance, Math.hypot(px - x, py - y) / 2, Math.hypot(nx - x, ny - y) / 2);
    path += ` L ${x + Math.sign(px - x) * radius} ${y + Math.sign(py - y) * radius}`;
    path += ` Q ${x} ${y} ${x + Math.sign(nx - x) * radius} ${y + Math.sign(ny - y) * radius}`;
  }
  if (points.length > 1) path += ' L ' + points.at(-1)!.join(' ');
  return path;
}

function corridor(x: number, y: number, tx: number, ty: number) {
  const d = (ty - y) * 2 / 3;
  return ` L ${x} ${y}` + (Math.abs(x - tx) < 1 ? ` L ${tx} ${ty}` :
    ` C ${x} ${y + d} ${tx} ${ty - d} ${tx} ${ty}`);
}

type Endpoint = { points: Point[]; node?: string };

// Reveal an approach from its gateway toward the node. Trim the polyline
// before rounding corners so a partial detour still respects obstacles.
function approach(points: Point[], progress: number) {
  const position = progress * (points.length - 1);
  const i = Math.floor(position);
  const result = points.slice(0, i + 1);
  if (position > i) {
    const [x, y] = points[i], [tx, ty] = points[i + 1];
    result.push([mix(x, tx, position - i), mix(y, ty, position - i)]);
  }
  return result;
}

function endpoint(tile: ProjectTile, slot: ProjectSlot | undefined, anchor: Anchor | undefined,
    entry: boolean, narrow: boolean, { shell, content }: ProjectReveal = { shell: 1, content: 1 }): Endpoint {
  const { width, header, pad } = projectMetrics(narrow);
  const y = entry ? tile.y : tile.y + tile.height;
  const center = tile.x + Math.min(width, tile.width) / 2;
  if (!slot || !shell) return { points: [[center, y]] };
  const { origin } = slot;
  const right = tile.x + tile.width, bottom = tile.y + tile.height;
  // The execution clip stops halfway through the padding. Leave the
  // connector on the shell until both the card and its approach fit.
  const node = anchor?.tile;
  let progress = 0;
  if (anchor && node && origin.x + node.x >= tile.x + pad / 2 && origin.y + node.y >= tile.y + header &&
      anchor.points.every(([x, y]) => x + origin.x <= right - clearance && y + origin.y <= bottom - clearance)) {
    const space = Math.min(right - origin.x - node.x - node.width, bottom - origin.y - node.y - node.height);
    progress = Math.max(0, Math.min(1, space / (pad / 2) - 1, content));
  }
  const approachPoints = progress && anchor ? anchor.points.map(([x, y]): Point => [origin.x + x, origin.y + y]) : [];
  if (entry) {
    const x = mix(center, tile.x + pad / 2, Math.min(1, shell * 2));
    const start: Point = [x, y];
    if (progress === 1) return { points: [start, [x, approachPoints[0][1]], ...approachPoints], node: node?.id };
    const shellY = y + (header + pad) * shell;
    if (progress < .25) {
      const shellX = tile.x + pad + Math.min(178, tile.width - 2 * pad) / 2;
      return { points: [start, [x, shellY], [mix(mix(center, shellX, shell), x, progress * 4), shellY]] };
    }
    const route: Point[] = [[x, shellY], [x, approachPoints[0][1]], ...approachPoints];
    return { points: [start, ...approach(route, (progress - .25) / .75)] };
  }
  const gate = anchor ? origin.x + anchor.points.at(-1)![0] : center;
  const x = mix(center, Math.min(right - pad, gate), content);
  if (!progress) return { points: [[x, y]] };
  if (progress === 1) return { points: [...approachPoints, [gate, y]], node: node?.id };
  const route: Point[] = [[x, y], [x, y - clearance], [gate, y - clearance], ...approachPoints.reverse()];
  return { points: approach(route, progress).reverse() };
}

export function handoffPath({ from, to }: ProjectEdge, layout: ProjectLayout,
    anchors: ReadonlyMap<string, HandoffAnchors>, narrow = false, reveal?: ReadonlyMap<string, ProjectReveal>) {
  const { inset, rowGap } = projectMetrics(narrow);
  const a = from.task.task_id, b = to.task.task_id;
  const source = endpoint(from, layout.slots.get(a), anchors.get(a)?.exit, false, narrow, reveal?.get(a));
  const target = endpoint(to, layout.slots.get(b), anchors.get(b)?.entry, true, narrow, reveal?.get(b));
  const sx = source.points.at(-1)![0], tx = target.points[0][0];
  const upper = (depth: number) => layout.rows[depth + 1][0].y - rowGap + inset;
  const lower = to.y - inset;
  let d = roundedPath(source.points, 'M');
  if (to.depth > from.depth + 1) {
    const rail = layout.bounds.x + layout.bounds.width;
    d += corridor(sx, upper(from.depth), rail, layout.rows[from.depth + 1][0].y - inset);
    d += corridor(rail, upper(to.depth - 1), tx, lower);
  } else d += corridor(sx, upper(from.depth), tx, lower);
  d += ' ' + roundedPath(target.points, 'L');
  return { d, fromNode: source.node, toNode: target.node };
}

export function projectEdge({ from, to, recovery }: ProjectEdge) {
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.dataset.from = from.task.task_id;
  path.dataset.to = to.task.task_id;
  path.classList.add('project-link');
  path.classList.toggle('dead-end', deadEnd(to));
  path.classList.toggle('recovery', recovery);
  path.setAttribute('marker-end', 'url(#handoff-arrow)');
  return path;
}

export function updateProjectEdge(path: SVGPathElement, edge: ProjectEdge, layout: ProjectLayout,
    anchors: ReadonlyMap<string, HandoffAnchors>, narrow = false, reveal?: ReadonlyMap<string, ProjectReveal>) {
  const { d, fromNode, toNode } = handoffPath(edge, layout, anchors, narrow, reveal);
  path.classList.toggle('handoff', layout.slots.has(edge.from.task.task_id) || layout.slots.has(edge.to.task.task_id));
  if (fromNode) path.dataset.fromNode = fromNode;
  else delete path.dataset.fromNode;
  if (toNode) path.dataset.toNode = toNode;
  else delete path.dataset.toNode;
  path.setAttribute('d', d);
}

const symbols = { running: 'pulse', waiting: 'ask', done: 'check', failed: 'close', cancelled: 'minus' } as const;

function signal(task: TaskSummary) {
  const { open_problems: count, evidence, next } = task;
  if (count) return el('span', 'line project-issues', icon('issue'),
    t(`${count} 个未解决问题`, `${count} open issue${count === 1 ? '' : 's'}`));
  if (task.status === 'done' && evidence) {
    const [first] = evidence.trim().split(/[，。；;\n]|[,.]\s/, 1);
    const proof = el('span', 'line project-evidence', icon('tick'), el('span', '', first || evidence));
    proof.title = evidence;
    return proof;
  }
  if (next) return el('span', 'line project-next', icon('next'), el('span', '', next));
}

export function projectTile(tile: ProjectTile, unread: number, open: (id: string) => void, preview: (id: string) => void,
    toggle: (id: string) => void) {
  const { task } = tile;
  const { task_id: id, goal, status, stage_count: stages, version } = task;
  const stats = t(`${stages} 阶段 · ${version} 节点`,
    `${stages} stage${stages === 1 ? '' : 's'} · ${version} node${version === 1 ? '' : 's'}`);
  const name = el('span', 'mono project-id', id);
  name.title = id;
  const head = el('span', 'line project-head',
    el('span', 'line project-status', icon(symbols[status]), statuses[status]), name,
    unread > 0 && el('span', 'mono project-unread', '+' + unread));
  const date = el('span', 'line project-range', icon('time'), time(task.started_at), '–', time(task.updated_at));
  const caption = el('span', 'project-goal', goal);
  caption.title = goal;
  const focus = t('专注打开 ↗', 'Focus ↗');
  const count = el('span', 'project-stats', stats);
  count.title = stats;
  const foot = el('span', 'line project-foot', count, el('span', 'project-enter', focus));
  const enter = button('project-open', `${focus} ${id} · ${statuses[status]} · ${goal}`,
    () => open(id), head, date, el('span', 'project-body', caption, signal(task)), foot);
  const action = t('展开 ▾', 'Expand ▾');
  const expand = button('project-expand', action + ' ' + id, () => toggle(id), action);
  expand.setAttribute('aria-expanded', 'false');
  const peek = button('project-preview', t('预览任务 ', 'Preview task ') + id, () => preview(id), icon('eye'));
  peek.title = t('预览任务', 'Preview task');
  const card = document.createDocumentFragment();
  card.append(enter, expand, peek);
  return card;
}
