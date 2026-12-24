import type { TaskSummary } from './types.js';
import { t } from './i18n.js';
import type { Box } from './layout.js';
import type { View } from './camera.js';
import { button, el, icon, statuses, time } from './ui.js';

type ProjectTile = Box & { task: TaskSummary };
type ProjectEdge = { from: ProjectTile; to: ProjectTile };
const desktop = { width: 320, height: 216, gap: 74, rowGap: 48 };
const compact = { width: 228, height: 170, gap: 36, rowGap: 28 };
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
  const { width, height, gap, rowGap } = narrow ? compact : desktop;
  const tiles = new Map<string, ProjectTile>();
  const edges: ProjectEdge[] = [];
  const roots: ProjectTile[] = [];
  const branches = new Map<ProjectTile, ProjectTile[]>();

  // The index arrives in last-update order. Build the lookup first so
  // explicit ancestry still wins on ties or after the clock moves back.
  const ordered = [...tasks].sort((a, b) =>
    a.started_at.localeCompare(b.started_at) || a.task_id.localeCompare(b.task_id));
  for (const task of ordered) tiles.set(task.task_id, { task, x: 0, y: 0, width, height });
  let previous: ProjectTile | undefined;
  let latest: ProjectTile | undefined;
  for (const tile of tiles.values()) {
    if (!latest || moreRecent(tile.task, latest.task)) latest = tile;
    const id = tile.task.parent_task;
    const parent = id ? tiles.get(id) : previous;
    // Never invent an edge for a parent outside the visible project.
    if (parent && !deadEnd(parent)) {
      const siblings = branches.get(parent) ?? [];
      siblings.push(tile);
      branches.set(parent, siblings);
      edges.push({ from: parent, to: tile });
    } else roots.push(tile);
    if (!id && !deadEnd(tile)) previous = tile;
  }

  // Each column contains one depth in parent order. Continuing branches
  // precede abandoned siblings, leaving the main route straight.
  for (const siblings of branches.values()) siblings.sort((a, b) => +deadEnd(a) - +deadEnd(b));
  const columns: ProjectTile[][] = [];
  let rows = 0;
  for (let column = roots; column.length; column = column.flatMap(tile => branches.get(tile) ?? [])) {
    columns.push(column);
    rows = Math.max(rows, column.length);
  }
  const pitch = height + rowGap;
  for (const [depth, column] of columns.entries()) {
    let top = depth ? 0 : Math.floor((rows - column.length) / 2) * pitch;
    for (const [i, tile] of column.entries()) {
      tile.x = depth * (width + gap);
      // Prefer the parent's row, reserving enough space for later siblings.
      tile.y = Math.min((rows - column.length + i) * pitch, Math.max(top, tile.y));
      top = tile.y + pitch;
      for (const child of branches.get(tile) ?? []) child.y = tile.y;
    }
  }
  const bounds = {
    x: 0, y: 0, width: Math.max(0, columns.length * (width + gap) - gap),
    height: Math.max(0, rows * pitch - rowGap),
  };
  return { bounds, tiles, edges, latest };
}

export function defaultExpandedTaskId(tasks: readonly TaskSummary[]) {
  let active: TaskSummary | undefined;
  for (const task of tasks) {
    if ((task.status === 'running' || task.status === 'waiting') &&
        (!active || moreRecent(task, active))) active = task;
  }
  return active?.task_id ?? layoutProject(tasks).latest?.task.task_id;
}

type Point = [number, number];
export type ProjectSlot = Box & { origin: { x: number; y: number }; path: string };
const desktopLane = { bandGap: 84, laneGap: 52, headerReserve: 54, padX: 24, padY: 20, minBodyHeight: 152 };
const compactLane = { bandGap: 56, laneGap: 36, headerReserve: 46, padX: 14, padY: 14, minBodyHeight: 114 };

function roundedPath(points: Point[]) {
  let path = 'M ' + points[0].join(' ');
  for (let i = 1; i < points.length - 1; i++) {
    const [x, y] = points[i];
    const [px, py] = points[i - 1], [nx, ny] = points[i + 1];
    const radius = Math.min(12, Math.hypot(px - x, py - y) / (i === 1 ? 1 : 2),
      Math.hypot(nx - x, ny - y) / (i === points.length - 2 ? 1 : 2));
    path += ` L ${x + Math.sign(px - x) * radius} ${y + Math.sign(py - y) * radius}`;
    path += ` Q ${x} ${y} ${x + Math.sign(nx - x) * radius} ${y + Math.sign(ny - y) * radius}`;
  }
  return path + ' L ' + points[points.length - 1].join(' ');
}

export function composeProject(skeleton: ReturnType<typeof layoutProject>, expandedInputs: ReadonlyMap<string, Box>,
    narrow = false) {
  const { bandGap, laneGap, headerReserve, padX, padY, minBodyHeight } = narrow ? compactLane : desktopLane;
  const { gap, rowGap } = narrow ? compact : desktop;
  const cards = [...skeleton.tiles.values()];
  const owners = cards.filter(card => expandedInputs.has(card.task.task_id))
    .sort((a, b) => a.x - b.x || a.y - b.y || a.task.task_id.localeCompare(b.task.task_id));
  const slots = new Map<string, ProjectSlot>();
  let minX = 0, maxX = skeleton.bounds.width, bottom = skeleton.bounds.height;
  let cursorY = bottom + bandGap;
  let trackIndex = 0;
  for (const owner of owners) {
    const id = owner.task.task_id;
    const inner = expandedInputs.get(id)!;
    const x = owner.x, y = cursorY;
    const width = Math.max(owner.width, inner.width + 2 * padX);
    const height = headerReserve + 2 * padY + Math.max(minBodyHeight, inner.height);
    const origin = { x: x + padX - inner.x, y: y + headerReserve + padY - inner.y };
    const startX = x + owner.width / 2, startY = owner.y + owner.height;
    const endX = x + Math.min(owner.width / 2, width / 2);
    const points: Point[] = [[startX, startY]];
    const blocks = (box: Box, at: number) => at >= box.x - 10 && at <= box.x + box.width + 10;
    const lowerCard = cards.some(card => card.y > owner.y && blocks(card, startX));
    // Walk back through earlier lanes in descending x order. A leftward
    // detour can itself be blocked even if the original stem was clear.
    let clearX = endX;
    for (const earlier of [...slots.values()].reverse()) {
      if (blocks(earlier, endX) || blocks(earlier, clearX)) clearX = earlier.x - 22 - trackIndex * 14;
    }
    if (lowerCard || clearX !== endX) {
      // Keep tracks inside even a narrow gutter. Lower cards exit above
      // the return channels of higher cards sharing their center line.
      const offset = -trackIndex * Math.min(4, 8 / Math.max(1, owners.length - 1));
      const channel = skeleton.bounds.height + 20 + offset;
      if (lowerCard) {
        const gutterX = x + owner.width + gap / 2 + offset;
        const exit = startY + rowGap / 2;
        points.push([startX, exit], [gutterX, exit], [gutterX, channel]);
        maxX = Math.max(maxX, gutterX);
      } else points.push([startX, channel]);
      points.push([clearX, channel]);
      if (clearX !== endX) {
        const approach = y - Math.min(laneGap - 8, 18 + trackIndex * 10);
        points.push([clearX, approach], [endX, approach]);
        minX = Math.min(minX, clearX);
      }
      trackIndex++;
    }
    points.push([endX, y]);
    slots.set(id, { x, y, width, height, origin, path: roundedPath(points) });
    maxX = Math.max(maxX, x + width);
    bottom = y + height;
    cursorY = bottom + laneGap;
  }
  return { bounds: { x: minX, y: 0, width: maxX - minX, height: bottom }, slots };
}

type SafeArea = { left: number; top: number; right: number; bottom: number };

export function headerBox(slot: Box, view: View, safe: SafeArea, height: number, previousBottom?: number): Box | undefined {
  const left = view.x + slot.x * view.zoom, right = left + slot.width * view.zoom;
  const top = view.y + slot.y * view.zoom, bottom = top + slot.height * view.zoom;
  if (bottom < safe.top + 36 || top > safe.bottom - 28 || right < safe.left + 48 || left > safe.right - 48) return;
  const safeWidth = safe.right - safe.left;
  const available = Math.max(180, Math.min(safeWidth, right - left, Math.max(320, slot.width * view.zoom)));
  const visible = Math.min(safe.right, right) - Math.max(safe.left, left);
  const width = Math.min(safeWidth, available, Math.max(180, visible));
  const minY = Math.max(safe.top, previousBottom ?? safe.top) + 4;
  if (minY + height > safe.bottom) return;
  const x = Math.max(safe.left, Math.min(left, right - width, safe.right - width));
  const y = Math.max(minY, Math.min(top + 8 * Math.min(1, view.zoom), bottom - height - 6, safe.bottom - height));
  return { x, y, width, height };
}

export function projectEdge({ from, to }: ProjectEdge) {
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  const x = from.x + from.width, mid = (x + to.x) / 2;
  const y = from.y + from.height / 2, target = to.y + to.height / 2;
  path.dataset.from = from.task.task_id;
  path.dataset.to = to.task.task_id;
  path.classList.add('project-link');
  path.classList.toggle('dead-end', deadEnd(to));
  path.setAttribute('marker-end', 'url(#arrow)');
  path.setAttribute('d', `M ${x} ${y} C ${mid} ${y}, ${mid} ${target}, ${to.x} ${target}`);
  return path;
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
    expanded: boolean, toggle: (id: string) => void) {
  const { task, x, y, width, height } = tile;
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
  const action = expanded ? t('收起 ▴', 'Collapse ▴') : t('展开 ▾', 'Expand ▾');
  const expand = button('project-expand', action + ' ' + id, () => toggle(id), action);
  expand.setAttribute('aria-expanded', String(expanded));
  const peek = button('project-preview', t('预览任务 ', 'Preview task ') + id, () => preview(id), icon('eye'));
  peek.title = t('预览任务', 'Preview task');
  const card = el('article', 'project-node', enter, expand, peek);
  card.dataset.taskId = id;
  card.dataset.status = status;
  card.dataset.tone = projectTone(status);
  card.classList.toggle('dead-end', deadEnd(tile));
  Object.assign(card.style, { left: x + 'px', top: y + 'px', width: width + 'px', height: height + 'px' });
  card.oncontextmenu = event => {
    event.preventDefault();
    preview(id);
  };
  return card;
}
