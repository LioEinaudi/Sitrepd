import { createTimeline, initialState, pause, play, seek, step, transitionAt, type ReplaySettings } from './timeline.js';
import { dismiss, mountReplay, unmountReplay, paintReviews, refreshReviews, renderBoard, renderProject, setupBoard, showEmpty } from './board.js';
import { setupDecisionReviews, type ReviewResponse } from './decision-reviews.js';
import { t } from './i18n.js';
import { setupPairing } from './pairing.js';
import { MAX_PINS, MAX_TREES, seen, setupFeaturedTrees, setupLanguage, type FeaturedTrees } from './preferences.js';
import { projectSidebar, type SidebarTree, type SidebarView } from './sidebar.js';
import { setupReminders, type ReminderResponse } from './reminders.js';
import { el, icon, button, time, statuses, type Detail, type Summary } from './ui.js';

type Index = { tasks: Summary[]; stale_seconds: number; server_time: number; demo: boolean; instance: string };
const nav = document.querySelector('nav')!;
const query = document.querySelector<HTMLInputElement>('#query')!;
const viewFeatured = document.getElementById('view-featured')!;
const viewAll = document.getElementById('view-all')!;
const showCurrent = document.getElementById('show-current')!;
const searchingAll = document.getElementById('searching-all')!;
const settings = document.getElementById('featured-settings')!;
const limit = document.querySelector<HTMLSelectElement>('#featured-limit')!;
const selectionStatus = document.getElementById('featured-status')!;
const automatic = document.getElementById('featured-auto')!;
const offline = document.getElementById('offline')!;
const connection = document.getElementById('connection')!;
const collapsed = new Set<string>();
let view: SidebarView = 'featured';
let featured: FeaturedTrees;
let tasks: readonly Summary[] = [];
let selected = new URLSearchParams(location.search).get('task') ?? '';
let project = new URLSearchParams(location.search).get('project') ?? '';
let current: Detail | undefined;
let instance = '';
let policyRevision: string | null = null;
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
  if (current && offline.hidden) reviews.bind(current, policyRevision);
  render();
}

function startReplay(cursor: number) {
  if (!current?.events.length || replay) return;
  reminders.clear();
  reviews.clear();
  replay = createSession(current, cursor);
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) replay?.stop();
});
document.addEventListener('keydown', event => {
  if (!replay || event.isComposing || event.repeat || event.defaultPrevented || event.ctrlKey || event.metaKey ||
      event.altKey || event.shiftKey || document.querySelector('dialog[open]') ||
      (event.target as Element).closest('#sidebar,input,textarea,select,[contenteditable]')) return;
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
  reminders.clear();
  reviews.clear();
  disposeReplay();
  if (current) showEmpty(true);
  current = undefined;
  select(task.project, id);
  renderNav();
  void poll();
}

function openProject(name: string) {
  if (!name) return;
  reminders.clear();
  reviews.clear();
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

function taskRow(row: Summary, badge?: HTMLElement | false) {
  const count = row.version - seen(current?.task_id === row.task_id ? current : row);
  const status = row.status === 'waiting' ? t('待处理', 'Waiting') : statuses[row.status];
  const task = button('task', row.task_id + ' ' + row.goal, () => openTask(row.task_id),
    el('span', 'goal', badge, row.goal),
    el('span', 'line task-info', el('span', 'mono', row.task_id), el('span', row.status, status),
      time(row.updated_at), count > 0 && el('span', 'unread', String(count))));
  task.dataset.taskId = row.task_id;
  task.setAttribute('aria-current', String(row.task_id === selected));
  task.title = row.goal;
  return task;
}

function pinButton({ rows: [row], fingerprint, pinned }: SidebarTree) {
  const target = row.project ? t('项目 ', 'project ') + row.project : t('独立任务 ', 'standalone task ') + row.task_id;
  const label = (pinned ? t('取消固定', 'Unpin ') : t('固定', 'Pin ')) + target;
  const pin = button('tree-pin', label, () => preferences.setPinned(fingerprint, !pinned), icon('pin'));
  pin.dataset.pin = fingerprint;
  pin.setAttribute('aria-pressed', String(pinned));
  pin.disabled = !pinned && featured.pins?.length === MAX_PINS;
  pin.title = pin.disabled ? t('已达到固定项上限', 'Pin capacity reached') : label;
  return pin;
}

function featuredStatus(shown: number, overflow: number) {
  if (featured.pins === null) return t('自动精选', 'Automatic selection');
  if (!shown) return t('暂无固定项', 'No pinned items');
  if (overflow) return t(`显示 ${shown} 项 · 另有 ${overflow} 项超出上限`, `${shown} shown · ${overflow} over limit`);
  return t(`已固定 ${shown} 项`, `${shown} pinned`);
}

function switchView(next: SidebarView) {
  view = next;
  nav.scrollTop = 0;
  document.getElementById('sidebar')!.scrollTop = 0;
  renderNav();
}

function replaceRows(content: DocumentFragment, focus: Element | null) {
  const scroll = nav.scrollTop;
  const replacing = focus instanceof HTMLButtonElement && nav.contains(focus);
  const pinIndex = replacing ? [...nav.querySelectorAll('.tree-pin')].indexOf(focus) : -1;
  nav.replaceChildren(content);
  nav.scrollTop = scroll;
  if (!replacing) return;

  // A quick unpin can remove the focused row. Continue at its neighbor.
  const buttons = [...nav.querySelectorAll<HTMLButtonElement>('button:enabled')];
  const same = buttons.find(b => b.className === focus.className &&
    b.dataset.taskId === focus.dataset.taskId && b.dataset.project === focus.dataset.project &&
    b.dataset.pin === focus.dataset.pin);
  const pins = buttons.filter(b => b.classList.contains('tree-pin'));
  const neighbor = pinIndex >= 0 ? pins[Math.min(pinIndex, pins.length - 1)] : undefined;
  (same ?? neighbor ?? (view === 'all' ? viewAll : viewFeatured)).focus();
}

function renderNav() {
  const locked = pairing.locked();
  const all = view === 'all';
  const focus = document.activeElement;
  viewFeatured.setAttribute('aria-pressed', String(!all));
  viewAll.setAttribute('aria-pressed', String(all));
  settings.hidden = locked || !all;
  if (locked) {
    nav.replaceChildren();
    viewFeatured.querySelector('.count')!.textContent = viewAll.querySelector('.count')!.textContent = '';
    selectionStatus.textContent = showCurrent.textContent = limit.value = '';
    searchingAll.hidden = showCurrent.hidden = automatic.hidden = true;
    return;
  }

  const { trees, featuredCount, totalCount, overflowCount, searchingAll: searching, activeOutside } =
    projectSidebar(tasks, featured, view, query.value, selected, project);
  viewFeatured.querySelector('.count')!.textContent = String(featuredCount);
  viewAll.querySelector('.count')!.textContent = String(totalCount);
  searchingAll.hidden = !searching;
  showCurrent.hidden = !activeOutside;
  showCurrent.textContent = activeOutside ? t('在全部中定位当前项', 'Show current in All') : '';
  limit.value = String(featured.maxTrees);
  automatic.hidden = featured.pins === null;
  const message = featuredStatus(featuredCount, overflowCount);
  if (selectionStatus.textContent !== message) selectionStatus.textContent = message;
  if (focus === automatic && automatic.hidden) limit.focus();
  else if (focus === showCurrent && showCurrent.hidden) viewFeatured.focus();

  const filtering = !!query.value.trim();
  const showPins = all || filtering || featured.pins !== null;
  const content = document.createDocumentFragment();
  const standalone: HTMLElement[] = [];
  for (const tree of trees) {
    const { rows, overLimit } = tree;
    const name = rows[0].project;
    const badge = overLimit && el('span', 'over-limit', t('超出上限', 'Over limit'));
    const pin = showPins && pinButton(tree);
    if (!name) {
      standalone.push(el('div', 'line standalone-row', taskRow(rows[0], badge), pin));
      continue;
    }
    const list = el('div', 'task-list', ...rows.map(row => taskRow(row)));
    list.hidden = collapsed.has(name) && !filtering;
    const toggle = button('project-toggle', t('展开或收起 ', 'Expand or collapse ') + name, () => {
      list.hidden = !list.hidden;
      if (!filtering) {
        if (list.hidden) collapsed.add(name);
        else collapsed.delete(name);
      }
      toggle.setAttribute('aria-expanded', String(!list.hidden));
    }, icon('down'));
    toggle.dataset.project = name;
    toggle.setAttribute('aria-expanded', String(!list.hidden));
    const title = button('project-title', name, () => openProject(name), icon('branch'),
      el('b', '', name), el('span', 'count', String(rows.length)));
    title.title = t('打开任务树 · ', 'Open task map · ') + name;
    title.dataset.project = name;
    title.setAttribute('aria-current', String(name === project && !selected));
    content.append(el('section', 'group', el('div', 'line project-row', toggle, title, badge, pin), list));
  }
  if (standalone.length) content.append(el('section', 'group standalone',
    el('h2', 'line', t('独立任务', 'Standalone'), el('span', 'count', String(standalone.length))),
    ...standalone));
  if (!trees.length) {
    if (!filtering && !all && featured.pins !== null) {
      const browse = t('浏览全部', 'Browse all');
      const restore = automatic.textContent!;
      content.append(el('div', 'empty-group', el('p', '', message),
        button('browse-all', browse, () => switchView('all'), browse),
        button('restore-auto', restore, () => preferences.restore(), restore)));
    } else content.append(el('p', 'empty-group', filtering ? t('没有匹配任务', 'No matching tasks') : t('暂无任务', 'No tasks')));
  }
  replaceRows(content, focus);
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

async function read<T>(path: string, signal?: AbortSignal, limit?: number) {
  const response = await fetch(path, {
    signal: AbortSignal.any([reads.signal, AbortSignal.timeout(4500), ...(signal ? [signal] : [])]), cache: 'no-store',
    headers: pairing.headers(), mode: 'same-origin', redirect: 'error',
  });
  if (response.status === 401) throw response;
  if (!response.ok) throw new Error(t('无法读取简报', 'Could not load reports'));
  const revision = response.headers.get('X-Sitrepd-Policy-Revision');
  if (!limit) return { data: await response.json() as T, revision };
  const reader = response.body!.getReader();
  const bytes = new Uint8Array(limit);
  let offset = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (offset + value.length > limit) {
      await reader.cancel();
      throw new Error('Oversized advisory');
    }
    bytes.set(value, offset);
    offset += value.length;
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset));
  return { data: JSON.parse(text) as T, revision };
}

const reviews = setupDecisionReviews(async (task, signal) => {
  try {
    const result = await read<ReviewResponse>(
      '/api/decision-reviews/' + encodeURIComponent(task.task_id) + '?version=' + task.version, signal, 16384);
    if (task !== current || replay || pairing.locked() || result.revision !== policyRevision)
      throw new Error('Outdated review');
    return result;
  } catch (error) {
    if (!signal.aborted && error instanceof Response && error.status === 401) pairing.lock();
    throw error;
  }
}, paintReviews);

const reminders = setupReminders(async (seq, signal) => {
  if (!current?.project || replay || pairing.locked() || policyRevision === null) return [];
  const task = current;
  const query = new URLSearchParams({ version: String(task.version) });
  if (seq !== undefined) query.set('problem_seq', String(seq));
  try {
    const { data, revision } = await read<ReminderResponse>(
      '/api/reminders/' + encodeURIComponent(task.task_id) + '?' + query, signal);
    if (signal.aborted || task !== current || replay || data.instance !== task.instance ||
        data.task_id !== task.task_id || data.version !== task.version || data.problem_seq !== seq ||
        data.trust !== 'untrusted_historical_data' || String(data.policy_revision) !== policyRevision ||
        revision !== policyRevision || !Array.isArray(data.items) || data.items.length > 3) return [];
    return data.items;
  } catch (error) {
    if (!signal.aborted && error instanceof Response && error.status === 401) pairing.lock();
    return [];
  }
});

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
    const { data: index, revision } = await read<Index>('/api/tasks');
    if (id !== requestId) return;
    const policyChanged = revision !== policyRevision;
    policyRevision = revision;
    staleMs = index.stale_seconds * 1000;
    clockOffset = index.server_time - Date.now();
    document.getElementById('demo')!.hidden = !index.demo;
    let changed = JSON.stringify(tasks) !== JSON.stringify(index.tasks);
    const previousTasks = tasks;
    tasks = index.tasks;
    if (!tasks.length) {
      if (changed || !instance) {
        reminders.clear();
        reviews.clear();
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
      reminders.clear();
      reviews.clear();
      disposeReplay();
      current = undefined;
      showEmpty(true);
    }
    if (!summary) {
      summary = fallback;
      current = undefined;
    }
    if (selected !== summary.task_id || project !== (summary.project ?? '')) select(summary.project, summary.task_id);
    if (current && !replay) {
      if (current.version !== summary.version || !offline.hidden) {
        reminders.clear();
        reviews.clear();
      } else {
        // Later work can challenge a decision even after its task has ended.
        const peers = (rows: readonly Summary[]) => rows.filter(row => row.project === project && row.task_id !== selected);
        const siblingChanged = current.project && changed && JSON.stringify(peers(previousTasks)) !== JSON.stringify(peers(tasks));
        if (policyChanged || siblingChanged) {
          reviews.bind(current, revision);
          refreshReviews();
          if (current.project && reminders.isOpen() && (policyChanged || current.status === 'running' || current.status === 'waiting'))
            reminders.refresh();
        }
      }
    }
    if (!current || instance !== index.instance || current.version !== summary.version || current.started_at !== summary.started_at ||
        current.updated_at !== summary.updated_at || !offline.hidden) {
      const previous = current;
      const cursor = previous?.version ?? 0;
      const { data } = await read<Omit<Detail, 'instance'>>(`/api/tasks/${encodeURIComponent(selected)}?after_seq=${cursor}`);
      if (id !== requestId) return;
      // A restore can race the index read. An empty delta is safe to append
      // only if the server still identifies the same last receipt.
      if (previous && (data.started_at !== previous.started_at || data.version < cursor ||
          data.version === cursor && (data.updated_at !== previous.updated_at ||
            data.last_event.event_id !== previous.last_event.event_id))) {
        reviews.clear();
        disposeReplay();
        current = undefined;
        showEmpty(true);
        return;
      }
      if (data.task_id !== selected || data.version !== cursor + data.events.length ||
          data.events.some((event, i) => event.seq !== cursor + i + 1)) {
        throw new Error(t('简报序号不连续', 'Report sequence is not contiguous'));
      }
      // A reader could have opened a panel on the old snapshot while the delta was in flight.
      reminders.clear();
      instance = index.instance;
      current = { ...data, instance, events: [...(previous?.events ?? []), ...data.events] };
      // A report can arrive between the list and detail reads.
      tasks = tasks.map(row => row === summary ? {
        ...row, actor: data.actor, status: data.status, updated_at: data.updated_at, version: data.version,
      } : row);
      if (replay) replay.arrivals(current.version);
      else {
        reviews.bind(current, revision);
        renderBoard(current, render, !previous);
      }
      changed = true;
    }
    if (changed) renderNav();
    checkSilence();
    connected(true);
  } catch (error) {
    if (id !== requestId) return;
    if (error instanceof Response && error.status === 401) pairing.lock();
    else {
      reviews.clear();
      connected(false);
    }
  } finally {
    if (id === requestId) timer = window.setTimeout(poll, 2000);
  }
}

const pairing = setupPairing(() => {
  reminders.clear();
  reviews.clear();
  policyRevision = null;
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
  view = 'featured';
  renderNav();
  document.getElementById('demo')!.hidden = true;
  showEmpty(true);
  connected(true);
}, poll);

for (let n = 1; n <= MAX_TREES; n++) limit.add(new Option(String(n)));
const preferences = setupFeaturedTrees(value => {
  featured = value;
  renderNav();
});
viewFeatured.onclick = () => switchView('featured');
viewAll.onclick = () => switchView('all');
limit.onchange = () => preferences.setLimit(Number(limit.value));
automatic.onclick = preferences.restore;
showCurrent.onclick = () => {
  const active = tasks.find(row => row.task_id === selected);
  collapsed.delete(active ? active.project ?? '' : project);
  switchView('all');
  const row = nav.querySelector<HTMLElement>('[aria-current=true]');
  row?.focus({ preventScroll: true });
  row?.scrollIntoView({ block: 'nearest' });
};

const relocalize = setupBoard(render, () => openProject(project), startReplay, reminders, reviews);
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
