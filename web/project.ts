import type { TaskSummary } from './types.js';
import { t } from './i18n.js';
import type { Box } from './layout.js';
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

export function projectTile(tile: ProjectTile, unread: number, open: (id: string) => void, preview: (id: string) => void) {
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
  const foot = el('span', 'line project-foot',
    el('span', 'project-stats', stats), el('span', 'line project-enter', t('进入画布', 'Open'), icon('next')));
  const enter = button('project-open', t('进入画布 ', 'Open ') + id + ' · ' + statuses[status] + ' · ' + goal,
    () => open(id), head, date, el('span', 'project-body', caption, signal(task)), foot);
  const peek = button('project-preview', t('预览任务 ', 'Preview task ') + id, () => preview(id), icon('eye'));
  peek.title = t('预览任务', 'Preview task');
  const card = el('article', 'project-node', enter, peek);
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
