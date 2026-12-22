import { createTimeline, initialState, pause, play, seek, step, transitionAt, type ReplaySettings } from './timeline.js';
import { dismiss, mountReplay, unmountReplay, renderBoard, renderProject, setupBoard, showEmpty } from './board.js';
import { t } from './i18n.js';
import { setupPairing } from './pairing.js';
import { seen, setupLanguage } from './preferences.js';
import { el, icon, button, time, statuses, type Detail, type Summary } from './ui.js';

type Index = { tasks: Summary[]; stale_seconds: number; server_time: number; demo: boolean; instance: string };
const nav = document.querySelector('nav')!;
const query = document.querySelector<HTMLInputElement>('#query')!;
const offline = document.getElementById('offline')!;
const connection = document.getElementById('connection')!;
const collapsed = new Set<string>();
let tasks: Summary[] = [];
let selected = new URLSearchParams(location.search).get('task') ?? '';
let project = new URLSearchParams(location.search).get('project') ?? '';
let current: Detail | undefined;
let instance = '';
let staleMs = Infinity;
let clockOffset = 0;
let requestId = 0;
let timer: number;
let reads = new AbortController();

let replay: ReturnType<typeof createSession> | undefined;

function createSession(task: Detail, cursor: number) {
  const timeline = createTimeline(task.events, task.instance);
  let state = initialState(timeline.events.length, cursor);
  if (cursor < state.horizon && !document.hidden) state = play(state);
  let generation = 0, timer = 0, presentation = 0, scrub = 0;
  let deadline = 0, duration = 0, remaining = 1, lastSeek = -Infinity;
  let idleUntil = Infinity, idleGap = 0;
  let displayed = cursor;
  const hud = mountReplay(timeline, seen(task), state, {
    pause: stop, toggle, step: advance, seek: move, configure, exit: returnLive, reproject: () => present(true),
  });

  function cancel() {
    generation++;
    window.clearTimeout(timer);
    cancelAnimationFrame(presentation);
    cancelAnimationFrame(scrub);
    scrub = 0;
  }

  // Share one wakeup between transition deadlines and the independent idle notice.
  function schedule() {
    const wake = Math.min(state.playing ? deadline : Infinity, idleUntil);
    if (!Number.isFinite(wake)) return;
    const token = generation;
    timer = window.setTimeout(() => {
      if (token !== generation) return;
      if (performance.now() < wake) return schedule();
      presentation = requestAnimationFrame(() => {
        if (token !== generation) return;
        const now = performance.now();
        if (now >= idleUntil) {
          idleUntil = Infinity;
          hud.idle(idleGap = 0);
        }
        if (state.playing && now >= deadline) tick(now);
        schedule();
      });
    }, Math.min(2_000_000_000, Math.max(0, Math.ceil(wake - performance.now()))));
  }

  function tick(now: number) {
    // Consume simultaneous receipts in order, yielding between bounded batches.
    for (let i = 0; i < 32; i++) {
      const gap = transitionAt(timeline, state.cursor, state).skippedIdleMs;
      if (gap) {
        idleUntil = now + 1500;
        hud.idle(idleGap = gap);
      }
      state = { ...state, cursor: state.cursor + 1 };
      remaining = 1;
      if (state.cursor === state.horizon) {
        state = pause(state);
        break;
      }
      duration = transitionAt(timeline, state.cursor, state).delayMs;
      deadline = now + duration;
      if (duration) break;
    }
    hud.controls(state);
    present();
  }

  function present(force = false) {
    if (force || state.cursor !== displayed) hud.show(displayed = state.cursor);
  }

  function freeze() {
    cancel();
    if (state.playing && duration)
      remaining = Math.max(0, Math.min(1, (deadline - performance.now()) / duration));
  }

  function resume() {
    hud.controls(state);
    if (state.playing) {
      duration = transitionAt(timeline, state.cursor, state).delayMs;
      deadline = performance.now() + duration * remaining;
    }
    schedule();
  }

  function stop() {
    freeze();
    state = pause(state);
    present();
    resume();
  }

  function configure(change: Partial<ReplaySettings>) {
    freeze();
    state = { ...state, ...change };
    present();
    resume();
  }

  function toggle() {
    if (state.playing) return stop();
    if (document.hidden) return;
    cancel();
    if (state.cursor === state.horizon) remaining = 1;
    state = play(state);
    present();
    hud.follow();
    resume();
  }

  function advance(direction: -1 | 1) {
    move(step(state, direction).cursor, false);
  }

  function move(target: number, drag: boolean) {
    state = seek(state, target);
    remaining = 1;
    if (!drag || !scrub) {
      cancel();
      schedule();
    }
    hud.controls(state);
    if (!drag) return present();
    if (scrub) return;
    const token = generation;
    const flush = (now: number) => {
      if (token !== generation) return;
      if (now - lastSeek < 32) {
        scrub = requestAnimationFrame(flush);
        return;
      }
      scrub = 0;
      lastSeek = now;
      present();
    };
    scrub = requestAnimationFrame(flush);
  }

  resume();
  return {
    stop, toggle, advance, cancel, arrivals: hud.arrivals,
    refresh(translate = false) {
      if (translate) hud.translate();
      hud.controls(state);
      hud.labels(displayed);
      hud.idle(idleGap);
      hud.arrivals(current!.version);
    },
  };
}

function disposeReplay() {
  if (!replay) return;
  replay.cancel();
  replay = undefined;
  unmountReplay();
}

function returnLive() {
  disposeReplay();
  render();
}

function startReplay(cursor: number) {
  if (!current?.events.length || replay) return;
  replay = createSession(current, cursor);
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) replay?.stop();
});
document.addEventListener('keydown', event => {
  if (!replay || event.isComposing || event.repeat || event.defaultPrevented || event.ctrlKey || event.metaKey ||
      event.altKey || event.shiftKey || document.querySelector('dialog[open]') ||
      (event.target as Element).closest('input,textarea,select,[contenteditable]')) return;
  if (event.key === ' ' && !(event.target as Element).closest('button')) replay.toggle();
  else if (event.key === ',' || event.key === '.') replay.advance(event.key === ',' ? -1 : 1);
  else return;
  event.preventDefault();
});

function select(name = '', id = '') {
  project = name;
  selected = id;
  const address = new URL(location.href);
  for (const [key, value] of [['project', name], ['task', id]]) {
    if (value) address.searchParams.set(key, value);
    else address.searchParams.delete(key);
  }
  if (address.href !== location.href) history.replaceState(history.state, '', address);
}

function openTask(id: string) {
  dismiss();
  if (selected === id && current) return;
  const task = tasks.find(row => row.task_id === id);
  if (!task) return;
  disposeReplay();
  if (current) showEmpty(true);
  current = undefined;
  select(task.project, id);
  renderNav();
  void poll();
}

function openProject(name: string) {
  if (!name) return;
  dismiss();
  disposeReplay();
  // Ignore a detail response already in flight when returning to the map.
  requestId++;
  window.clearTimeout(timer);
  current = undefined;
  select(name);
  render();
  timer = window.setTimeout(poll, 2000);
}

function taskRow(row: Summary) {
  const count = row.version - seen(current?.task_id === row.task_id ? current : row);
  const status = row.status === 'waiting' ? t('待处理', 'Waiting') : statuses[row.status];
  const task = button('task', row.task_id + ' ' + row.goal, () => openTask(row.task_id),
    el('span', 'goal', row.goal),
    el('span', 'line task-info', el('span', 'mono', row.task_id), el('span', row.status, status),
      time(row.updated_at), count > 0 && el('span', 'unread', String(count))));
  task.dataset.taskId = row.task_id;
  task.setAttribute('aria-current', String(row.task_id === selected));
  task.title = row.goal;
  return task;
}

function renderNav() {
  const scroll = nav.scrollTop;
  const term = query.value.toLowerCase().trim();
  const groups = new Map<string, Summary[]>();
  const standalone: Summary[] = [];
  for (const row of tasks) {
    const name = row.project ?? '';
    if (![name, row.task_id, row.actor, row.goal].some(s => s.toLowerCase().includes(term))) continue;
    if (!name) standalone.push(row);
    else {
      if (!groups.has(name)) groups.set(name, []);
      groups.get(name)!.push(row);
    }
  }
  const content = document.createDocumentFragment();
  for (const [name, rows] of groups) {
    const list = el('div', 'task-list', ...rows.map(taskRow));
    list.hidden = collapsed.has(name) && !term;
    const toggle = button('project-toggle', t('展开或收起 ', 'Expand or collapse ') + name, () => {
      list.hidden = !list.hidden;
      if (list.hidden) collapsed.add(name);
      else collapsed.delete(name);
      toggle.setAttribute('aria-expanded', String(!list.hidden));
    }, icon('down'));
    toggle.setAttribute('aria-expanded', String(!list.hidden));
    const title = button('project-title', name, () => openProject(name), icon('branch'),
      el('b', '', name), el('span', 'count', String(rows.length)));
    title.title = t('打开任务树 · ', 'Open task map · ') + name;
    title.dataset.project = name;
    title.setAttribute('aria-current', String(name === project && !selected));
    content.append(el('section', 'group', el('div', 'line project-row', toggle, title), list));
  }
  if (standalone.length) content.append(el('section', 'group standalone',
    el('h2', 'line', t('独立任务', 'Standalone'), el('span', 'count', String(standalone.length))),
    ...standalone.map(taskRow)));
  if (!content.childNodes.length) content.append(el('p', 'empty-group', term ? t('没有匹配任务', 'No matching tasks') : t('暂无任务', 'No tasks')));
  nav.replaceChildren(content);
  nav.scrollTop = scroll;
}

function checkSilence() {
  const notice = document.getElementById('silent');
  if (notice && current && !replay) {
    notice.hidden = !['waiting', 'running'].includes(current.status)
      || Date.now() + clockOffset - Date.parse(current.updated_at) <= staleMs;
  }
}

function render() {
  renderNav();
  if (replay) replay.refresh();
  else if (current) renderBoard(current, render);
  else if (project && !selected) {
    const rows = tasks.filter(row => row.project === project);
    if (rows.length) renderProject(rows, openTask);
  }
  checkSilence();
}

async function read<T>(path: string): Promise<T> {
  const response = await fetch(path, {
    signal: AbortSignal.any([reads.signal, AbortSignal.timeout(4500)]), cache: 'no-store',
    headers: pairing.headers(), mode: 'same-origin', redirect: 'error',
  });
  if (response.status === 401) throw response;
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
  if (pairing.locked()) return;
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
        disposeReplay();
        instance = index.instance;
        current = undefined;
        showEmpty(false);
        renderNav();
      }
      connected(true);
      return;
    }
    let summary = tasks.find(row => row.task_id === selected);
    const fallback = tasks.find(row => row.status === 'waiting') ?? tasks.find(row => row.status === 'running') ?? tasks[0];
    // The project view is served entirely from the task index. A task deep
    // link always wins, including a standalone one with a stale project name.
    if (!project && !selected && fallback.project && tasks.filter(row => row.project === fallback.project).length > 1) {
      select(fallback.project);
    }
    if (project && !selected && tasks.some(row => row.project === project)) {
      if (changed || instance !== index.instance) render();
      instance = index.instance;
      connected(true);
      return;
    }
    // Invalidate synchronously, even if fetching the replacement history fails.
    if (current && (!summary || instance !== index.instance || current.started_at !== summary.started_at ||
        current.version > summary.version || current.version === summary.version && current.updated_at !== summary.updated_at)) {
      disposeReplay();
      current = undefined;
      showEmpty(true);
    }
    if (!summary) {
      summary = fallback;
      current = undefined;
    }
    if (selected !== summary.task_id || project !== (summary.project ?? '')) select(summary.project, summary.task_id);
    if (!current || instance !== index.instance || current.version !== summary.version || current.started_at !== summary.started_at ||
        current.updated_at !== summary.updated_at || !offline.hidden) {
      const previous = current;
      const cursor = previous?.version ?? 0;
      const data = await read<Omit<Detail, 'instance'>>(`/api/tasks/${encodeURIComponent(selected)}?after_seq=${cursor}`);
      if (id !== requestId) return;
      // A restore can race the index read. An empty delta is safe to append
      // only if the server still identifies the same last receipt.
      if (previous && (data.started_at !== previous.started_at || data.version < cursor ||
          data.version === cursor && (data.updated_at !== previous.updated_at ||
            data.last_event.event_id !== previous.last_event.event_id))) {
        disposeReplay();
        current = undefined;
        showEmpty(true);
        return;
      }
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
      if (replay) replay.arrivals(current.version);
      else renderBoard(current, render, !previous);
      changed = true;
    }
    if (changed) renderNav();
    checkSilence();
    connected(true);
  } catch (error) {
    if (id !== requestId) return;
    if (error instanceof Response && error.status === 401) pairing.lock();
    else connected(false);
  } finally {
    if (id === requestId) timer = window.setTimeout(poll, 2000);
  }
}

const pairing = setupPairing(() => {
  disposeReplay();
  // Invalidate both the index and detail requests before dropping the snapshot.
  requestId++;
  window.clearTimeout(timer);
  reads.abort();
  reads = new AbortController();
  document.querySelector<HTMLDialogElement>('dialog[open]')?.close();
  // Keep a requested deep link through initial pairing only.
  if (instance || tasks.length) select();
  tasks = [];
  current = undefined;
  instance = '';
  collapsed.clear();
  query.value = '';
  nav.replaceChildren();
  document.getElementById('demo')!.hidden = true;
  showEmpty(true);
  connected(true);
}, poll);

const relocalize = setupBoard(render, () => openProject(project), startReplay);
setupLanguage(() => {
  pairing.translate();
  query.placeholder = t('搜索项目、任务、目标或 Agent', 'Search projects, tasks, goals or agents');
  if (connection.className) connected(offline.hidden);
  else connection.setAttribute('aria-label', t('连接中', 'Connecting'));
  renderNav();
  const map = !!project && !selected && tasks.some(row => row.project === project);
  relocalize(current, map || !!replay);
  replay?.refresh(true);
  if (map) renderProject(tasks.filter(row => row.project === project), openTask);
});
query.before(icon('search'));
query.oninput = renderNav;
window.addEventListener('storage', event => {
  if (!event.key || event.key === 'sitrepd:modules' || event.key.startsWith('sitrepd:seen:')) render();
});
window.addEventListener('online', poll);
window.setInterval(checkSilence, 1000);
void poll();
