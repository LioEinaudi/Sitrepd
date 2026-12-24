import { createTimeline, initialState, pause, play, seek, step, transitionAt, type ReplaySettings } from './timeline.js';
import { applyBoardSettings, closeTransientPanels, dismiss, mountReplay, unmountReplay, paintReviews, refreshReviews,
  renderBoard, renderProject, setupBoard, showEmpty, type ProjectChange } from './board.js';
import { setupDecisionReviews, type ReviewResponse } from './decision-reviews.js';
import { t } from './i18n.js';
import { setupPairing } from './pairing.js';
import { MAX_PINS, MAX_TREES, seen, setupCanvasSettings, setupFeaturedTrees, setupLanguage,
  setupPreferences, slotFingerprint, type FeaturedTrees } from './preferences.js';
import { defaultExpandedTaskId } from './project.js';
import { projectSidebar, type SidebarTree, type SidebarView } from './sidebar.js';
import { setupReminders, type ReminderResponse } from './reminders.js';
import { el, icon, button, time, statuses, type Detail, type Summary } from './ui.js';

type Index = { tasks: Summary[]; stale_seconds: number; server_time: number; demo: boolean; instance: string };
const sidebar = document.getElementById('sidebar')!;
const nav = document.querySelector('nav')!;
const query = document.querySelector<HTMLInputElement>('#query')!;
const viewFeatured = document.getElementById('view-featured')!;
const viewAll = document.getElementById('view-all')!;
const showCurrent = document.getElementById('show-current')!;
const searchingAll = document.getElementById('searching-all')!;
const featuredBar = document.getElementById('featured-bar')!;
const featuredToggle = document.getElementById('featured-toggle')!;
const featuredSettings = document.getElementById('featured-settings')!;
const featuredProjects = document.getElementById('featured-projects')!;
const projectOptions = new Map<string, ReturnType<typeof createProjectOption>>();
const limit = document.querySelector<HTMLSelectElement>('#featured-limit')!;
const selectionStatus = document.getElementById('featured-status')!;
const automatic = document.getElementById('featured-auto')!;
const offline = document.getElementById('offline')!;
const connection = document.getElementById('connection')!;
const collapsed = new Set<string>();
let view: SidebarView = 'featured';
let featuredOpen = false;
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

let projectSession: ProjectSession | undefined;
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
  if (projectSession && (name !== project || id)) closeProject();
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

function openTaskAtReplay(id: string, seq: number) {
  // Replay the exact history the inspector displayed, even if a newer report is already in flight.
  const snapshot = projectSession?.slots.get(id)?.detail;
  if (!snapshot?.events[seq - 1]) return;
  openTask(id);
  current = snapshot;
  renderBoard(current, render, true);
  startReplay(seq);
}

function openProject(name: string) {
  const rows = tasks.filter(row => row.project === name);
  if (!name || !rows.length) return;
  reminders.clear();
  reviews.clear();
  dismiss();
  disposeReplay();
  // Ignore a detail response already in flight when returning to the map.
  requestId++;
  window.clearTimeout(timer);
  current = undefined;
  select(name);
  updateProject(rows, true);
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

function pinButton({ project, fingerprint, pinned }: SidebarTree) {
  const label = (pinned ? t('取消固定项目 ', 'Unpin project ') : t('固定项目 ', 'Pin project ')) + project;
  const pin = button('tree-pin', label, () => preferences.setPinned(fingerprint, !pinned), icon('pin'));
  pin.dataset.pin = fingerprint;
  pin.setAttribute('aria-pressed', String(pinned));
  pin.disabled = !pinned && featured.pins?.length === MAX_PINS;
  pin.title = pin.disabled ? t('已达到固定项上限', 'Pin capacity reached') : label;
  return pin;
}

function featuredStatus(shown: number, selection = featured) {
  if (selection.pins === null) return t('自动精选', 'Automatic selection');
  const status = shown ? t(`已选 ${shown} 个项目`, `${shown} selected`) : t('暂未选择项目', 'No projects selected');
  return status + (selection.pins.length >= MAX_PINS ? t(' · 已达上限', ' · Capacity reached') : '');
}

function createProjectOption(fp: string, project: string) {
  const input = el('input');
  input.type = 'checkbox';
  input.onchange = () => {
    if (pairing.locked()) return;
    preferences.setPinned(fp, input.checked);
    input.checked = preferences.read().pins?.includes(fp) ?? false;
  };
  const name = el('span', 'featured-name');
  name.textContent = project;
  name.classList.toggle('ws-edge', project.trim() !== project);
  const meta = el('span', 'featured-meta');
  const row = el('label', 'featured-project', input, name, meta);
  return { row, input, name, meta };
}

function clearProjectOptions() {
  for (const { input, name } of projectOptions.values()) {
    input.checked = false;
    input.onchange = null;
    name.textContent = '';
  }
  projectOptions.clear();
  featuredProjects.replaceChildren();
}

function renderProjectOptions(projects: SidebarTree[], focus: Element | null) {
  if (featuredSettings.hidden) {
    if (featuredProjects.firstChild) clearProjectOptions();
    return;
  }
  const focused = focus instanceof HTMLInputElement && featuredProjects.contains(focus);
  const index = focused ? [...featuredProjects.children].indexOf(focus.parentElement!) : -1;
  const available = new Set(projects.map(tree => tree.fingerprint));
  for (const [fp, option] of projectOptions) {
    if (!available.has(fp)) {
      option.row.remove();
      projectOptions.delete(fp);
    }
  }
  if (!projects.length) {
    featuredProjects.replaceChildren(el('p', 'featured-empty', t('暂无父项目', 'No parent projects')));
    return focused ? featuredToggle : undefined;
  }
  featuredProjects.querySelector('.featured-empty')?.remove();
  const full = (featured.pins?.length ?? 0) >= MAX_PINS;
  const options = projects.map(({ fingerprint, project, pinned, autoSelected, rows }) => {
    let option = projectOptions.get(fingerprint);
    if (!option) {
      option = createProjectOption(fingerprint, project!);
      projectOptions.set(fingerprint, option);
    }
    option.input.checked = pinned;
    option.input.disabled = !pinned && full;
    const meta = featured.pins === null && autoSelected
      ? t(`自动 · ${rows.length}`, `Auto · ${rows.length}`) : String(rows.length);
    if (option.meta.textContent !== meta) option.meta.textContent = meta;
    return option;
  });

  // Insert around the focused row. Moving the row itself would blur its checkbox.
  const anchor = focused ? options.findIndex(option => option.input === focus) : -1;
  for (let i = anchor - 1; i >= 0; i--) {
    const next = options[i + 1].row;
    if (next.previousElementSibling !== options[i].row) featuredProjects.insertBefore(options[i].row, next);
  }
  for (let i = anchor + 1; i < options.length; i++) {
    const next = i ? options[i - 1].row.nextElementSibling : featuredProjects.firstElementChild;
    if (next !== options[i].row) featuredProjects.insertBefore(options[i].row, next);
  }
  if (!focused) return;
  if (anchor >= 0 && !focus.disabled) return focus;
  const enabled = options.filter(option => !option.input.disabled);
  return enabled[Math.min(index, enabled.length - 1)]?.input ?? featuredToggle;
}

function switchView(next: SidebarView) {
  view = next;
  nav.scrollTop = 0;
  sidebar.scrollTop = 0;
  renderNav();
}

function replaceRows(content: DocumentFragment, focus: Element | null) {
  const replacing = focus instanceof HTMLButtonElement && nav.contains(focus);
  const pinIndex = replacing ? [...nav.querySelectorAll('.tree-pin')].indexOf(focus) : -1;
  nav.replaceChildren(content);
  if (!replacing) return;

  // A quick unpin can remove the focused row. Continue at its neighbor.
  const buttons = [...nav.querySelectorAll<HTMLButtonElement>('button:enabled')];
  const same = buttons.find(b => b.className === focus.className &&
    b.dataset.taskId === focus.dataset.taskId && b.dataset.project === focus.dataset.project &&
    b.dataset.pin === focus.dataset.pin);
  const pins = buttons.filter(b => b.classList.contains('tree-pin'));
  const neighbor = pinIndex >= 0 ? pins[Math.min(pinIndex, pins.length - 1)] : undefined;
  (same ?? neighbor ?? (view === 'all' ? viewAll : viewFeatured)).focus({ preventScroll: true });
}

function renderNav() {
  if (pairing.locked()) return;
  const sidebarScroll = sidebar.scrollTop;
  const pickerScroll = featuredProjects.scrollTop;
  const navScroll = nav.scrollTop;
  const all = view === 'all';
  const focus = document.activeElement;
  viewFeatured.setAttribute('aria-pressed', String(!all));
  viewAll.setAttribute('aria-pressed', String(all));
  featuredBar.hidden = all;
  featuredSettings.hidden = all || !featuredOpen;
  featuredToggle.setAttribute('aria-expanded', String(!featuredSettings.hidden));

  const { trees, projects, featuredCount, totalCount, searchingAll: searching, activeOutside } =
    projectSidebar(tasks, featured, view, query.value, selected, project);
  viewFeatured.querySelector('.count')!.textContent = String(featuredCount);
  viewAll.querySelector('.count')!.textContent = String(totalCount);
  searchingAll.hidden = !searching;
  showCurrent.hidden = !activeOutside;
  showCurrent.textContent = activeOutside ? t('在全部中定位当前项', 'Show current in All') : '';
  if (focus !== limit) limit.value = String(featured.maxTrees);
  automatic.hidden = featured.pins === null;
  const message = featuredStatus(featuredCount);
  if (selectionStatus.textContent !== message) selectionStatus.textContent = message;
  if (focus === automatic && automatic.hidden) limit.focus({ preventScroll: true });
  else if (focus === showCurrent && showCurrent.hidden) viewFeatured.focus({ preventScroll: true });
  const target = renderProjectOptions(projects, focus);

  const filtering = !!query.value.trim();
  const showPins = all || filtering || featured.pins !== null;
  const content = document.createDocumentFragment();
  const standalone: HTMLElement[] = [];
  for (const tree of trees) {
    const { rows, project: name } = tree;
    if (name === null) {
      standalone.push(el('div', 'line standalone-row', taskRow(rows[0])));
      continue;
    }
    const pin = showPins && pinButton(tree);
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
    content.append(el('section', 'group', el('div', 'line project-row', toggle, title, pin), list));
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
    } else content.append(el('p', 'empty-group', filtering ? t('没有匹配任务', 'No matching tasks')
      : all ? t('暂无任务', 'No tasks') : t('暂无父项目', 'No parent projects')));
  }
  replaceRows(content, focus);
  if (target && document.activeElement !== target) target.focus({ preventScroll: true });
  featuredProjects.scrollTop = pickerScroll;
  nav.scrollTop = navScroll;
  sidebar.scrollTop = sidebarScroll;
  dialog?.syncFeatured();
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
  else projectSession?.draw();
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

type TaskDelta = Omit<Detail, 'instance'>;

function replaced(previous: Summary | Detail, summary: Summary) {
  return previous.started_at !== summary.started_at || previous.version > summary.version ||
    previous.version === summary.version && previous.updated_at !== summary.updated_at;
}

class InvalidDelta extends Error {}

function reconcileTaskDelta(previous: Detail | undefined, summary: Summary, instance: string, data: TaskDelta): Detail {
  const cursor = previous?.version ?? 0;
  // A restore can race the index read. An empty delta must identify the same last receipt.
  if (data.task_id !== summary.task_id || data.project !== summary.project || data.started_at !== summary.started_at ||
      data.version < summary.version || data.version === summary.version && data.updated_at !== summary.updated_at ||
      !Array.isArray(data.events) || data.version !== cursor + data.events.length ||
      data.events.some((event, i) => event.seq !== cursor + i + 1 || event.task_id !== summary.task_id) ||
      previous && (previous.instance !== instance || previous.started_at !== data.started_at ||
        !data.events.length && (previous.updated_at !== data.updated_at ||
          previous.last_event.event_id !== data.last_event?.event_id ||
          previous.last_event.received_at !== data.last_event.received_at))) {
    throw new InvalidDelta(t('简报序号不连续', 'Report sequence is not contiguous'));
  }
  return { ...data, instance, events: [...(previous?.events ?? []), ...data.events] };
}

function readTask(id: string, cursor: number, signal?: AbortSignal) {
  return read<TaskDelta>(`/api/tasks/${encodeURIComponent(id)}?after_seq=${cursor}`, signal);
}

type SlotData = {
  summary: Summary;
  generation: number;
  aheadOfPoll?: number;
  controller?: AbortController;
  detail?: Detail;
  error?: boolean;
};

class ProjectSession {
  readonly slots = new Map<string, SlotData>();
  private generation = 0;

  constructor(readonly name: string, readonly instance: string, private rows: Summary[]) {
    const mode = canvasSettings.settings.projectExpansion;
    if (mode === 'none') return;
    const saved = mode === 'remember' ? canvasSettings.expanded(name) : undefined;
    if (saved) this.restore(saved);
    else {
      const id = defaultExpandedTaskId(rows);
      const task = rows.find(row => row.task_id === id);
      if (task) this.expand(task);
    }
  }

  private expand(summary: Summary) {
    this.slots.set(summary.task_id, { summary, generation: 0 });
  }

  private remove(id: string, slot: SlotData) {
    slot.generation++;
    slot.controller?.abort();
    slot.detail = undefined;
    this.slots.delete(id);
  }

  dispose() {
    this.generation++;
    for (const [id, slot] of this.slots) this.remove(id, slot);
    this.rows = [];
  }

  private restore(saved: string[]) {
    for (const row of this.rows) {
      const slot = this.slots.get(row.task_id);
      const expanded = saved.includes(slotFingerprint(this.name, row.task_id, row.started_at));
      if (!slot && expanded) this.expand(row);
      if (slot && !expanded) this.remove(row.task_id, slot);
    }
  }

  settingsChanged(expansionChanged: boolean) {
    if (expansionChanged && canvasSettings.settings.projectExpansion === 'remember') {
      const saved = canvasSettings.expanded(this.name);
      if (saved) this.restore(saved);
      this.pump();
    }
    this.draw({ kind: expansionChanged ? 'remote' : 'settings' });
  }

  private toggle(id: string) {
    const row = this.rows.find(row => row.task_id === id);
    if (!row) return;
    const slot = this.slots.get(id);
    if (slot) this.remove(id, slot);
    else this.expand(row);
    if (canvasSettings.settings.projectExpansion === 'remember')
      canvasSettings.remember(this.name, [...this.slots.values()].map(slot => slot.summary));
    this.pump();
    this.draw({ kind: 'toggle', id, expanded: !slot });
  }

  draw(change: ProjectChange = { kind: 'redraw' }) {
    const { densityControl, entryCamera } = canvasSettings.settings;
    renderProject(this.rows, {
      slots: this.slots, densityControl, entryCamera, change, open: openTask,
      toggle: id => this.toggle(id), replay: openTaskAtReplay,
    });
  }

  // A detail can finish after an index poll started but before its older snapshot arrives.
  // Only that overlapping poll can be stale. A later rollback must still reset the slot.
  reconcileIndex(index: Index, poll: number) {
    if (index.instance !== this.instance) return;
    for (const [i, row] of index.tasks.entries()) {
      const slot = this.slots.get(row.task_id);
      if (slot?.aheadOfPoll === poll && row.project === this.name &&
          row.started_at === slot.summary.started_at && row.version < slot.summary.version) {
        index.tasks[i] = slot.summary;
      }
    }
  }

  update(rows: Summary[], changed: boolean, entering: boolean) {
    this.rows = rows;
    const tasks = new Map(rows.map(row => [row.task_id, row]));
    for (const [id, slot] of [...this.slots]) {
      const row = tasks.get(id);
      if (!row || replaced(slot.summary, row) || slot.detail && replaced(slot.detail, row)) {
        this.remove(id, slot);
        if (row) this.expand(row);
        changed = true;
      } else {
        slot.summary = row;
        slot.error = false;
      }
    }
    this.pump();
    if (changed) {
      renderNav();
      this.draw({ kind: entering ? 'entry' : 'poll' });
    }
  }

  // Limit parallel reads without tying the lifetime of a slot to the index poll that started it.
  private pump() {
    let available = 4;
    for (const slot of this.slots.values()) if (slot.controller) available--;
    for (const slot of this.slots.values()) {
      if (!available) break;
      if (slot.controller || slot.error || slot.detail && slot.detail.version >= slot.summary.version) continue;
      available--;
      void this.load(slot);
    }
  }

  private async load(slot: SlotData) {
    const session = this.generation, generation = slot.generation;
    const expired = () => session !== this.generation || generation !== slot.generation;
    const { summary, detail } = slot;
    const controller = slot.controller = new AbortController();
    try {
      const { data } = await readTask(summary.task_id, detail?.version ?? 0, controller.signal);
      if (expired()) return;
      // A later index may already know this version. Validate against it when available.
      const expected = data.version === slot.summary.version ? slot.summary : summary;
      slot.detail = reconcileTaskDelta(detail, expected, this.instance, data);
      if (data.version > slot.summary.version) {
        const previous = slot.summary;
        slot.aheadOfPoll = requestId;
        slot.summary = {
          ...previous, actor: data.actor, status: data.status, next: data.next,
          updated_at: data.updated_at, version: data.version, stage_count: data.stage_count ?? previous.stage_count,
          open_problems: data.problem_counts?.open ?? data.open_problems.length,
          closed_problems: data.problem_counts?.closed ?? previous.closed_problems,
        };
        const advance = (row: Summary) => row === previous ? slot.summary : row;
        this.rows = this.rows.map(advance);
        tasks = tasks.map(advance);
        renderNav();
      }
    } catch (error) {
      if (expired()) return;
      if (error instanceof Response && error.status === 401) return pairing.lock();
      if (error instanceof InvalidDelta) slot.detail = undefined;
      slot.error = true;
    }
    slot.controller = undefined;
    this.draw({ kind: 'detail', id: summary.task_id });
    this.pump();
  }
}

function closeProject() {
  if (!projectSession) return;
  projectSession.dispose();
  projectSession = undefined;
  showEmpty(true);
}

function updateProject(rows: Summary[], changed: boolean) {
  if (!projectSession || projectSession.name !== project || projectSession.instance !== instance) {
    closeProject();
    projectSession = new ProjectSession(project, instance, rows);
    projectSession.update(rows, true, true);
  } else projectSession.update(rows, changed, false);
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
  if (!canvasSettings.settings.showReminders || !current?.project || replay || pairing.locked() || policyRevision === null) return [];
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
    projectSession?.reconcileIndex(index, id);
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
        closeProject();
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
    // A task deep link always wins, including a standalone one with a stale project name.
    if (!project && !selected && fallback.project && tasks.filter(row => row.project === fallback.project).length > 1) {
      select(fallback.project);
    }
    const rows = project && !selected ? tasks.filter(row => row.project === project) : [];
    if (rows.length) {
      instance = index.instance;
      updateProject(rows, changed);
      connected(true);
      return;
    }
    // Invalidate synchronously, even if fetching the replacement history fails.
    if (current && (!summary || instance !== index.instance || replaced(current, summary))) {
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
      const { data } = await readTask(selected, previous?.version ?? 0);
      if (id !== requestId) return;
      current = reconcileTaskDelta(previous, summary, index.instance, data);
      // A reader could have opened a panel on the old snapshot while the delta was in flight.
      reminders.clear();
      instance = index.instance;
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
    else if (error instanceof InvalidDelta && current) {
      reminders.clear();
      reviews.clear();
      disposeReplay();
      current = undefined;
      showEmpty(true);
    } else {
      reviews.clear();
      connected(false);
    }
  } finally {
    if (id === requestId) timer = window.setTimeout(poll, 2000);
  }
}

let dialog: ReturnType<typeof setupPreferences> | undefined;
const pairing = setupPairing(() => {
  // Invalidate both the index and detail requests before dropping the snapshot.
  requestId++;
  window.clearTimeout(timer);
  reads.abort();
  reads = new AbortController();
  closeProject();
  disposeReplay();
  reminders.clear();
  reviews.clear();
  policyRevision = null;
  dialog?.discard();
  // Keep a requested deep link through initial pairing only.
  if (instance || tasks.length) select();
  tasks = [];
  current = undefined;
  instance = '';
  collapsed.clear();
  query.value = '';
  view = 'featured';
  featuredOpen = false;
  clearProjectOptions();
  nav.replaceChildren();
  viewFeatured.setAttribute('aria-pressed', 'true');
  viewAll.setAttribute('aria-pressed', 'false');
  viewFeatured.querySelector('.count')!.textContent = viewAll.querySelector('.count')!.textContent = '';
  selectionStatus.textContent = showCurrent.textContent = limit.value = '';
  searchingAll.hidden = showCurrent.hidden = automatic.hidden = true;
  featuredToggle.setAttribute('aria-expanded', 'false');
  featuredBar.hidden = featuredSettings.hidden = true;
  sidebar.scrollTop = featuredProjects.scrollTop = nav.scrollTop = 0;
  document.getElementById('demo')!.hidden = true;
  showEmpty(true);
  connected(true);
}, () => {
  // Other tabs may have changed the language or settings while this tab was locked.
  applyBoardSettings(false, false);
  relocalize();
  void poll();
});

const canvasSettings = setupCanvasSettings(({ densityChanged, modulesChanged, expansionChanged, resetAuxiliary }) => {
  if (pairing.locked()) return;
  applyBoardSettings(resetAuxiliary, modulesChanged, replay ? undefined : current);
  if (modulesChanged) replay?.refresh();
  if (projectSession) {
    const restore = canvasSettings.settings.projectExpansion === 'remember' && !!expansionChanged?.(project);
    if (restore || densityChanged) projectSession.settingsChanged(restore);
  }
});
for (let n = 1; n <= MAX_TREES; n++) limit.add(new Option(String(n)));
const preferences = setupFeaturedTrees(value => {
  featured = value;
  if (pairing.locked()) return;
  renderNav();
});
viewFeatured.onclick = () => switchView('featured');
viewAll.onclick = () => switchView('all');
featuredToggle.prepend(icon('options'));
featuredToggle.onclick = () => {
  if (pairing.locked() || view !== 'featured') return;
  featuredOpen = !featuredOpen;
  renderNav();
};
limit.onchange = () => {
  if (pairing.locked()) return;
  preferences.setLimit(Number(limit.value));
  limit.value = String(featured.maxTrees);
};
limit.onblur = () => {
  if (!pairing.locked()) limit.value = String(featured.maxTrees);
};
automatic.onclick = preferences.restore;
showCurrent.onclick = () => {
  const active = tasks.find(row => row.task_id === selected);
  collapsed.delete(active ? active.project ?? '' : project);
  switchView('all');
  const row = nav.querySelector<HTMLElement>('[aria-current=true]');
  row?.focus({ preventScroll: true });
  row?.scrollIntoView({ block: 'nearest' });
};

const relocalize = setupBoard(() => openProject(project), startReplay, reminders, reviews);
dialog = setupPreferences(canvasSettings, preferences, closeTransientPanels, selection => {
  const { featuredCount } = projectSidebar(tasks, selection, 'featured', '');
  return featuredStatus(featuredCount, selection);
});
dialog.syncFeatured();
setupLanguage(() => {
  pairing.translate();
  query.placeholder = t('搜索项目、任务、目标或 Agent', 'Search projects, tasks, goals or agents');
  if (pairing.locked()) return;
  dialog?.labels();
  if (connection.className) connected(offline.hidden);
  else connection.setAttribute('aria-label', t('连接中', 'Connecting'));
  renderNav();
  relocalize(current, !!projectSession || !!replay);
  replay?.refresh(true);
  projectSession?.draw();
});
query.before(icon('search'));
query.oninput = renderNav;
window.addEventListener('storage', event => {
  if (pairing.locked()) return;
  if (event.key === null || event.key.startsWith('sitrepd:seen:')) render();
});
window.addEventListener('online', poll);
window.setInterval(checkSilence, 1000);
void poll();
