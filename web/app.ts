import { dismiss, renderBoard, setupBoard, showEmpty } from './board.js';
import { t } from './i18n.js';
import { seen, setupLanguage } from './preferences.js';
import { el, icon, button, time, statuses, type Detail, type Summary } from './ui.js';

type Index = { tasks: Summary[]; stale_seconds: number; server_time: number; demo: boolean; instance: string };
const nav = document.querySelector('nav')!;
const query = document.querySelector<HTMLInputElement>('#query')!;
const offline = document.getElementById('offline')!;
const connection = document.getElementById('connection')!;
const groups = [
  { title: () => t('待处理', 'Waiting'), id: 'waiting', statuses: ['waiting'] },
  { title: () => statuses.running, id: 'running', statuses: ['running'] },
  { title: () => t('已结束', 'Ended'), id: 'ended', statuses: ['done', 'failed', 'cancelled'] },
];

let tasks: Summary[] = [];
let selected = new URL(location.href).searchParams.get('task') ?? '';
let current: Detail | undefined;
let instance = '';
let staleMs = Infinity;
let clockOffset = 0;
let requestId = 0;
let timer: number;

function selectTask(taskId: string) {
  selected = taskId;
  current = undefined;
  const url = new URL(location.href);
  url.searchParams.set('task', taskId);
  history.replaceState(history.state, '', url);
}

function renderNav() {
  const scroll = nav.scrollTop;
  const term = query.value.toLowerCase().trim();
  const visible = tasks.filter(row => [row.task_id, row.actor, row.goal].some(s => s.toLowerCase().includes(term)));
  nav.replaceChildren(...groups.filter(g => g.id !== 'waiting' || tasks.some(row => row.status === 'waiting')).map(group => {
    const rows = visible.filter(row => group.statuses.includes(row.status));
    const title = el('h2', 'line', el('i', 'dot ' + group.id), group.title(), el('span', 'count', String(rows.length)));
    const list = el('div', 'task-list');
    for (const row of rows) {
      const count = row.version - seen(current?.task_id === row.task_id ? current : row);
      const task = button('task', row.task_id + ' ' + row.goal, () => {
        dismiss();
        if (selected === row.task_id) return;
        selectTask(row.task_id);
        showEmpty(true);
        renderNav();
        void poll();
      }, el('span', 'goal', row.goal),
      el('span', 'line task-info', el('span', 'mono', row.task_id),
        group.id === 'ended' && statuses[row.status], time(row.updated_at),
        count > 0 && el('span', 'unread', String(count))));
      task.setAttribute('aria-current', String(row.task_id === selected));
      task.title = row.goal;
      list.append(task);
    }
    if (!rows.length) list.append(el('p', 'empty-group', term ? t('没有匹配任务', 'No matching tasks') : t('暂无任务', 'No tasks')));
    return el('div', 'group', title, list);
  }));
  nav.scrollTop = scroll;
}

function checkSilence() {
  const notice = document.getElementById('silent');
  if (notice && current) {
    notice.hidden = !['waiting', 'running'].includes(current.status)
      || Date.now() + clockOffset - Date.parse(current.updated_at) <= staleMs;
  }
}

function render() {
  renderNav();
  if (current) renderBoard(current, render);
  checkSilence();
}

async function read<T>(path: string): Promise<T> {
  const response = await fetch(path, { signal: AbortSignal.timeout(4500), cache: 'no-store' });
  if (!response.ok) throw new Error(t('无法读取简报', 'Could not load reports'));
  return response.json();
}

function connected(ok: boolean) {
  offline.hidden = ok;
  connection.className = ok ? 'online' : 'disconnected';
  connection.title = ok ? t('服务在线', 'Service online') : t('服务断开', 'Service offline');
  connection.setAttribute('aria-label', connection.title);
}

async function poll() {
  window.clearTimeout(timer);
  const id = ++requestId;
  try {
    const index = await read<Index>('/api/tasks');
    if (id !== requestId) return;
    staleMs = index.stale_seconds * 1000;
    clockOffset = index.server_time - Date.now();
    document.getElementById('demo')!.hidden = !index.demo;
    let changed = JSON.stringify(tasks) !== JSON.stringify(index.tasks);
    tasks = index.tasks;
    if (!tasks.length) {
      if (changed || !instance) {
        instance = index.instance;
        current = undefined;
        showEmpty(false);
        renderNav();
      }
      connected(true);
      return;
    }
    let summary = tasks.find(row => row.task_id === selected);
    if (!summary) {
      summary = tasks.find(row => row.status === 'waiting') ?? tasks.find(row => row.status === 'running') ?? tasks[0];
      selectTask(summary.task_id);
    }
    if (!current || instance !== index.instance || current.version !== summary.version || current.started_at !== summary.started_at ||
        current.updated_at !== summary.updated_at || !offline.hidden) {
      const previous = current && instance === index.instance && current.started_at === summary.started_at &&
        (current.version < summary.version || current.updated_at === summary.updated_at) ? current : undefined;
      const cursor = previous?.version ?? 0;
      const data = await read<Omit<Detail, 'instance'>>(`/api/tasks/${encodeURIComponent(selected)}?after_seq=${cursor}`);
      if (id !== requestId) return;
      if (data.task_id !== selected || data.version !== cursor + data.events.length ||
          data.events.some((event, i) => event.seq !== cursor + i + 1)) {
        throw new Error(t('简报序号不连续', 'Report sequence is not contiguous'));
      }
      instance = index.instance;
      current = { ...data, instance, events: [...(previous?.events ?? []), ...data.events] };
      // A report can arrive between the list and detail reads.
      Object.assign(summary, {
        actor: data.actor, status: data.status, updated_at: data.updated_at, version: data.version,
      });
      renderBoard(current, render, !previous);
      changed = true;
    }
    if (changed) renderNav();
    checkSilence();
    connected(true);
  } catch {
    if (id === requestId) connected(false);
  } finally {
    if (id === requestId) timer = window.setTimeout(poll, 2000);
  }
}

const relocalize = setupBoard(render);
setupLanguage(() => {
  query.placeholder = t('搜索任务、目标或 Agent', 'Search tasks, goals or agents');
  if (connection.className) connected(offline.hidden);
  else connection.setAttribute('aria-label', t('连接中', 'Connecting'));
  renderNav();
  relocalize(current);
});
query.before(icon('search'));
query.oninput = renderNav;
window.addEventListener('storage', event => {
  if (!event.key || event.key === 'sitrepd:modules' || event.key.startsWith('sitrepd:seen:')) render();
});
window.addEventListener('online', poll);
window.setInterval(checkSilence, 1000);
void poll();
