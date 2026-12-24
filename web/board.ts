import { projectAt, summaryAt, type ReplaySettings, type ReplayState, type Timeline } from './timeline.js';
import { preciseStamp } from './timing.js';
import { TreeCanvas, type ProjectActions } from './canvas.js';
import type { DecisionReviews, ReviewMap } from './decision-reviews.js';
import { paintDecisions } from './decisions.js';
import { t } from './i18n.js';
import { canvasSettings, markRead, modules, seen, setupNodeKinds, setupSidebar, setupTheme } from './preferences.js';
import { NODE_KINDS } from './projection.js';
import type { Reminders } from './reminders.js';
import { kindLabel } from './tiles.js';
import { el, icon, button, statuses, time, type Detail, type Summary } from './ui.js';

export type { ProjectActions, ProjectChange } from './canvas.js';

const byId = (id: string) => document.getElementById(id)!;
const drawer = byId('sidebar');
const modulePanel = byId('hud-panel');
const taskInfo = byId('task-popover');
const guide = byId('guide');
const typePanel = byId('type-panel');
const typeButton = byId('node-types');
const empty = byId('empty');
const unread = byId('unread');
const back = byId('project-back');
const canvas = new TreeCanvas(dismiss);
let loading = true;

function hidePanel(panel: HTMLElement) {
  panel.hidden = true;
  document.querySelectorAll(`[aria-controls="${panel.id}"]`).forEach(b => b.setAttribute('aria-expanded', 'false'));
}

export function closeTransientPanels() {
  document.getElementById('replay-more')?.setAttribute('aria-expanded', 'false');
  for (const panel of [taskInfo, guide, typePanel]) hidePanel(panel);
}

function closePopups() {
  closeTransientPanels();
  if (modulePanel.dataset.active) canvas.reminders?.clear();
  hidePanel(modulePanel);
  delete modulePanel.dataset.active;
  delete modulePanel.dataset.preview;
  modulePanel.replaceChildren();
}

export function dismiss() {
  closePopups();
  if (!drawer.inert) byId('sidebar-toggle').click();
}

function openPanel(panel: HTMLElement, control: HTMLElement) {
  dismiss();
  canvas.closeInspector();
  panel.hidden = false;
  control.setAttribute('aria-expanded', 'true');
}

function setupNodeTypes() {
  const reset = typePanel.querySelector('button')!;
  const options = byId('type-options');
  typeButton.prepend(icon('filter'));
  const count = typeButton.querySelector('.mono')!;
  const choices = NODE_KINDS.map(kind => {
    const input = el('input');
    input.type = 'checkbox';
    input.value = kind;
    const label = el('span');
    options.append(el('label', 'line', input, label));
    return { kind, input, label };
  });
  const selected = () => new Set(choices.filter(c => c.input.checked).map(c => c.kind));
  function labels() {
    for (const { label, kind } of choices) label.textContent = kindLabel(kind);
    const title = t('节点类型', 'Node types') + ' · ' + count.textContent;
    typeButton.setAttribute('aria-label', title);
    typeButton.title = t('勾选要显示的节点类型', 'Choose which types of steps to show');
  }
  const save = setupNodeKinds((visible, resetAll) => {
    canvas.setVisibleNodeKinds(visible, resetAll);
    for (const { input, kind } of choices) input.checked = visible.has(kind);
    count.textContent = visible.size + '/' + NODE_KINDS.length;
    typeButton.classList.toggle('filtered', visible.size < NODE_KINDS.length);
    reset.disabled = visible.size === NODE_KINDS.length && !canvas.hasFullViewFolds;
    labels();
  });
  options.onchange = () => save(selected());
  canvas.showCategory = kind => save(selected().add(kind));
  canvas.resetKinds = () => save();
  reset.onclick = () => {
    save();
    choices[0].input.focus();
  };
  byId('no-matches').querySelector('button')!.onclick = () => {
    save();
    typeButton.focus();
  };
  typeButton.onclick = () => {
    if (!typePanel.hidden) return closePopups();
    dismiss();
    reset.disabled = selected().size === NODE_KINDS.length && !canvas.hasFullViewFolds;
    typePanel.hidden = false;
    typeButton.setAttribute('aria-expanded', 'true');
    choices[0].input.focus();
  };
  function outside(event: Event) {
    if (!typePanel.hidden && !(event.target as Element).closest('#node-filter')) closePopups();
  }
  document.addEventListener('pointerdown', outside);
  document.addEventListener('focusin', outside);
  return labels;
}

export function refreshReviews() {
  if (canvas.inspectedDecision || byId('modules').querySelector('[data-module=decisions]')) canvas.reviews?.show();
}

export function paintReviews(items: ReviewMap) {
  paintDecisions(items);
  canvas.paintReview(items);
}

function dock(snapshot: () => Detail, read: () => number, counters?: Record<string, string>, pause?: () => void) {
  const active = modulePanel.dataset.active;
  const scroll = modulePanel.scrollTop;
  const controls = modules().filter(m => m.visible).map(mod => {
    const card = () => mod.card({ task: snapshot(), seen: read(), reviews: counters ? undefined : canvas.reviews });
    const initial = counters ? undefined : card();
    const badge = counters?.[mod.id] ?? initial?.badge;
    const title = mod.title();
    const trigger = button('pill module', title, () => {
      if (modulePanel.dataset.active === mod.id) closePopups();
      else {
        pause?.();
        openPanel(modulePanel, trigger);
        populate();
      }
    }, icon(mod.icon), el('span', 'module-name', title), badge && el('span', 'mono', badge));
    trigger.dataset.module = mod.id;
    trigger.setAttribute('aria-controls', modulePanel.id);
    trigger.setAttribute('aria-expanded', String(active === mod.id));
    trigger.title = title;
    function populate() {
      const content = initial ?? card();
      modulePanel.dataset.active = mod.id;
      modulePanel.replaceChildren(
        el('div', 'panel-title line', icon(mod.icon), el('h2', '', title), content.actions,
          button('dismiss', t('收起', 'Close ') + title, closePopups, icon('close'))),
        content.summary, ...(content.history ? [content.history(!counters && canvas.reminders?.enabled ? canvas.reminders.show : undefined)] : []));
    }
    if (mod.id === active) populate();
    return trigger;
  });
  byId('modules').replaceChildren(...controls);
  if (active && !controls.some(c => c.dataset.module === active)) closePopups();
  else modulePanel.scrollTop = scroll;
}

function emptyLabels() {
  byId('task-name').textContent = loading ? t('读取中…', 'Loading…') : t('暂无任务', 'No tasks');
  empty.replaceChildren(...(loading ? [t('正在读取简报…', 'Loading reports…')] : [
    icon('inbox'), el('b', '', t('等待第一条简报', 'Waiting for the first report')),
    el('span', '', t('主 Agent 调用 report_event 后，任务将在这里展开。', 'Tasks appear here when the main agent calls report_event.')),
  ]));
}

export function showEmpty(isLoading: boolean) {
  closePopups();
  canvas.show(undefined, 0, true);
  entry.hidden = stageEntry.hidden = true;
  loading = isLoading;
  back.hidden = true;
  back.replaceChildren();
  back.removeAttribute('title');
  back.removeAttribute('aria-label');
  emptyLabels();
  unread.hidden = true;
  unread.onclick = null;
  unread.replaceChildren();
  unread.removeAttribute('aria-label');
  byId('silent').hidden = true;
  byId('silent').replaceChildren();
  byId('modules').replaceChildren();
  taskInfo.replaceChildren();
  empty.hidden = false;
}

export function renderProject(tasks: Summary[], actions: ProjectActions) {
  entry.hidden = stageEntry.hidden = true;
  const name = tasks[0].project!;
  const stage = byId('canvas-stage');
  if (stage.dataset.level !== 'project') closePopups();
  stage.setAttribute('aria-label', t('项目任务树', 'Project Task Map'));
  byId('modules').replaceChildren();
  byId('silent').hidden = back.hidden = empty.hidden = unread.hidden = true;
  unread.onclick = null;
  const title = t('任务树', 'Task Map');
  byId('task-summary').title = t('项目总览', 'Project overview');
  byId('task-name').replaceChildren(icon('branch'), el('b', '', name), el('span', 'map-label', title + ' · ' + tasks.length));
  const done = tasks.filter(task => task.status === 'done').length;
  taskInfo.replaceChildren(el('b', '', name), el('p', '', t('已完成 ', 'Completed ') + done + ' / ' + tasks.length),
    el('p', 'muted', t('展开任务查看节点，专注打开进入执行画布。右键或点预览查看摘要。',
      'Expand tasks to compare nodes. Choose Focus to open one task, or right-click to preview it.')));

  function toggle(id: string) {
    dismiss();
    actions.toggle(id);
  }

  function preview(id: string) {
    const task = tasks.find(row => row.task_id === id);
    if (!task) return closePopups();
    const expanded = actions.slots.has(id);
    const label = expanded ? t('收起 ▴', 'Collapse ▴') : t('展开 ▾', 'Expand ▾');
    const expand = button('project-expand', label, () => toggle(id), label);
    expand.setAttribute('aria-expanded', String(expanded));
    modulePanel.dataset.preview = id;
    modulePanel.hidden = false;
    modulePanel.replaceChildren(
      el('div', 'panel-title line', el('h2', 'mono', id), el('span', task.status, statuses[task.status]),
        button('dismiss', t('关闭预览', 'Close preview'), closePopups, icon('close'))),
      el('p', 'original', task.goal),
      task.parent_task ? el('p', 'muted', t('父任务 · ', 'Parent task · ') + task.parent_task) : '',
      el('p', 'muted', t('阶段 ', 'Stages ') + task.stage_count + t(' · 节点 ', ' · Nodes ') + task.version),
      el('p', 'muted', t('未解决 ', 'Open issues ') + task.open_problems + t(' · 已解决 ', ' · Resolved ') + task.closed_problems),
      task.next ? el('p', 'next-step', el('b', '', t('下一步', 'Next')), task.next) : '',
      task.evidence ? el('p', 'evidence', task.evidence) : '',
      el('div', 'line preview-actions', expand,
        button('primary', t('进入画布', 'Focus ↗'), () => actions.open(id), t('进入画布', 'Focus ↗'))));
  }
  canvas.showProject(tasks, { ...actions, toggle }, id => {
    dismiss();
    preview(id);
  });
  if (modulePanel.dataset.preview) preview(modulePanel.dataset.preview);
}

function taskLabels(task: Omit<Detail, 'events' | 'open_problems'>, read?: number) {
  byId('task-summary').title = t('任务详情', 'Task details');
  byId('canvas-stage').setAttribute('aria-label', t('任务执行画布', 'Execution Canvas'));
  back.hidden = !task.project;
  if (task.project) {
    back.title = t('返回项目任务树 · ', 'Back to task map · ') + task.project;
    back.setAttribute('aria-label', back.title);
    back.replaceChildren(icon('back'), el('span', '', task.project));
  }
  if (read !== undefined) {
    const count = task.version - read;
    unread.textContent = `+${count} ${t('新节点', 'new')} ✓`;
    unread.setAttribute('aria-label', t(`标为已读，${count} 个新节点`, `Mark as read, ${count} new`));
    unread.hidden = !count;
  }
  const scroll = taskInfo.scrollTop;
  taskInfo.replaceChildren(
    el('div', 'line', el('b', 'mono', task.task_id), el('span', task.status, statuses[task.status])),
    el('p', '', task.goal),
    task.next && task.status === 'running' ? el('p', '', t('下一步　', 'Next step · ') + task.next) : '',
    task.pending_ask ? el('p', 'pending', task.pending_ask.text + t(' · 请在原会话答复', ' · Reply in the original session')) : '',
    el('p', 'muted', t('Agent 自报 · 最后汇报 ', 'Agent reports · Last report '), time(task.updated_at)));
  taskInfo.scrollTop = scroll;
}

function liveLabels(task: Detail, read: number) {
  taskLabels(task, read);
  byId('silent').replaceChildren(icon('time'), t('状态未知，最后汇报于 ', 'Status unknown. Last report at '), time(task.updated_at));
  dock(() => task, () => read);
}

type Actions = {
  reproject(): void;
  toggle(): void;
  pause(): void;
  seek(cursor: number, drag: boolean): void;
  step(direction: -1 | 1): void;
  configure(change: Partial<ReplaySettings>): void;
  exit(): void;
};

const transport = byId('transport');
const entry = byId('replay');
const stageEntry = byId('replay-stage');

export function mountReplay(timeline: Timeline, read: number, state: ReplayState, actions: Actions) {
  dismiss();
  unread.hidden = byId('silent').hidden = entry.hidden = stageEntry.hidden = true;
  unread.onclick = null;
  unread.replaceChildren();
  unread.removeAttribute('aria-label');
  byId('silent').replaceChildren();
  transport.append(document.querySelector<HTMLTemplateElement>('#transport-controls')!.content.cloneNode(true));
  transport.hidden = false;
  document.body.classList.add('replaying');
  const range = byId('replay-range') as HTMLInputElement;
  const speed = byId('replay-speed') as HTMLSelectElement;
  const pacing = byId('replay-pacing') as HTMLSelectElement;
  const skip = byId('replay-skip') as HTMLInputElement;
  const play = byId('replay-play') as HTMLButtonElement;
  const previous = byId('replay-prev') as HTMLButtonElement;
  const next = byId('replay-next') as HTMLButtonElement;
  const more = byId('replay-more');
  const receipt = byId('replay-time') as HTMLTimeElement;
  const live = byId('replay-live');
  const idle = byId('replay-idle');
  const { horizon } = state;
  const label = (node: HTMLElement, text: string) => {
    node.title = text;
    node.setAttribute('aria-label', text);
  };
  range.max = String(horizon);
  range.oninput = () => actions.seek(range.valueAsNumber, true);
  range.onchange = () => actions.seek(range.valueAsNumber, false);
  speed.onchange = () => actions.configure({ speed: Number(speed.value) as ReplaySettings['speed'] });
  pacing.onchange = () => actions.configure({ pacing: pacing.value as ReplaySettings['pacing'] });
  skip.onchange = () => actions.configure({ skipIdle: skip.checked });
  play.onclick = actions.toggle;
  play.disabled = horizon === 1;
  previous.append(icon('back'));
  next.append(icon('next'));
  previous.onclick = () => actions.step(-1);
  next.onclick = () => actions.step(1);
  byId('replay-return').onclick = actions.exit;
  byId('replay-center').append(icon('spotlight'));
  byId('replay-center').onclick = () => {
    more.setAttribute('aria-expanded', 'false');
    canvas.followReplay(true);
  };
  more.onclick = () => {
    const open = more.getAttribute('aria-expanded') !== 'true';
    if (open) {
      dismiss();
      canvas.closeInspector();
    }
    more.setAttribute('aria-expanded', String(open));
  };

  function translate() {
    const title = t('历史回放', 'Historical Replay');
    transport.setAttribute('aria-label', title);
    byId('replay-label').textContent = title;
    label(previous, t('上一事件', 'Previous event'));
    label(next, t('下一事件', 'Next event'));
    label(byId('replay-center'), t('跟随当前事件', 'Recenter on current event'));
    label(range, t('回放进度', 'Replay position'));
    label(speed, t('播放速度', 'Playback speed'));
    label(more, t('回放选项', 'Replay options'));
    label(pacing, t('播放节奏', 'Pacing'));
    pacing.options[0].text = t('事件顺序', 'Event order');
    pacing.options[1].text = t('实际时间', 'Real time');
    skip.nextElementSibling!.textContent = t('跳过空闲', 'Skip idle');
    skip.parentElement!.title = t('压缩超过 10 秒的接收间隔', 'Compress gaps over 10 seconds between receipts');
    const exit = byId('replay-return');
    label(exit, t('返回实时', 'Return to Live'));
    exit.replaceChildren(el('span', '', t('返回实时', 'Return to Live')), el('span', '', t('实时', 'Live')));
  }

  function controls({ cursor, playing, pacing }: ReplayState) {
    previous.disabled = cursor <= 1;
    next.disabled = cursor === horizon;
    skip.disabled = pacing !== 'realtime';
    label(play, playing ? t('暂停', 'Pause') : t('播放', 'Play'));
    if (play.getAttribute('aria-pressed') !== String(playing)) {
      play.setAttribute('aria-pressed', String(playing));
      play.replaceChildren(playing ? 'Ⅱ' : icon('start'));
    }
    range.value = String(cursor);
    byId('replay-count').textContent = cursor + ' / ' + horizon;
    receipt.dateTime = timeline.events[cursor - 1].received_at;
    receipt.title = preciseStamp(receipt.dateTime);
    receipt.textContent = receipt.title.slice(-8);
    range.setAttribute('aria-valuetext', cursor + ' / ' + horizon + ' · ' + receipt.title);
  }

  let visible = state.cursor;
  const snapshot = () => projectAt(timeline, visible);
  function labels(cursor: number, rebuild = true) {
    visible = cursor;
    const historical = summaryAt(timeline, cursor);
    const { open, closed, decisions, questions } = timeline.meta[cursor - 1];
    byId('task-name').firstElementChild!.className = 'dot ' + historical.status;
    taskLabels(historical);
    const badges: Record<string, string> = {
      problems: open + '/' + (open + closed), decisions: String(decisions),
      requests: historical.pending_ask ? t('待答', 'Pending') : String(questions),
    };
    if (rebuild || modulePanel.dataset.active) {
      dock(snapshot, () => Math.min(visible, read), badges, actions.pause);
    } else {
      for (const control of byId('modules').querySelectorAll<HTMLElement>('[data-module]')) {
        const badge = control.querySelector('.mono');
        const value = badges[control.dataset.module!];
        if (badge && value !== badge.textContent) badge.textContent = value;
      }
    }
  }

  translate();
  controls(state);
  labels(state.cursor);
  canvas.beginReplay(timeline.events, read, state.cursor, actions.pause, actions.reproject);
  return {
    controls, labels,
    show(cursor: number) {
      if (visible !== cursor) labels(cursor, false);
      canvas.showReplayCursor(cursor);
    },
    follow() { dismiss(); canvas.followReplay(); },
    translate() {
      translate();
      canvas.relocalize();
    },
    arrivals(total: number) {
      live.hidden = total <= horizon;
      live.textContent = live.hidden ? '' : '+' + (total - horizon) + t(' 条实时', ' live') + ' · ' + total;
      live.title = live.textContent;
    },
    idle(ms: number) {
      const minutes = Math.round(ms / 60_000);
      const seconds = Math.round(ms / 1000);
      idle.hidden = !ms;
      idle.textContent = !ms ? '' : ms >= 60_000
        ? t(`已跳过 ${minutes} 分钟空闲`, `Skipped ${minutes}m idle`)
        : t(`已跳过 ${seconds} 秒空闲`, `Skipped ${seconds}s idle`);
    },
  };
}

export function unmountReplay() {
  closePopups();
  canvas.endReplay();
  transport.hidden = true;
  transport.removeAttribute('aria-label');
  transport.replaceChildren();
  document.body.classList.remove('replaying');
  byId('modules').replaceChildren();
  taskInfo.replaceChildren();
}

export function renderBoard(task: Detail, update: () => void, reset = false) {
  const read = seen(task);
  empty.hidden = true;
  entry.hidden = stageEntry.hidden = !task.events.length;
  canvas.show(task, read, reset);
  byId('task-name').replaceChildren(el('i', 'dot ' + task.status), el('b', 'mono', task.task_id),
    el('span', 'goal', task.goal));
  // Bind to the rendered snapshot, never the possibly newer index in flight.
  unread.onclick = () => { markRead(task); update(); };
  liveLabels(task, read);
}

export function applyBoardSettings(reset: boolean, modulesChanged: boolean, live?: Detail) {
  const { minimapMode, showReminders } = canvasSettings();
  canvas.setMinimapMode(minimapMode, reset);
  const enabling = showReminders && !canvas.reminders!.enabled;
  canvas.reminders!.setEnabled(showReminders);
  if (!live) return;
  if (modulesChanged || enabling && modulePanel.dataset.active === 'problems') dock(() => live, () => seen(live));
  if (enabling) canvas.refreshInspector();
}

export function setupBoard(toProject: () => void, start: (cursor: number) => void,
    reminders: Reminders, reviews: DecisionReviews) {
  canvas.startReplay = start;
  canvas.reminders = reminders;
  canvas.reviews = reviews;
  applyBoardSettings(false, false);
  const nodeTypes = setupNodeTypes();
  entry.prepend(icon('start'));
  stageEntry.prepend(icon('branch'));
  entry.onclick = () => start(1);
  stageEntry.onclick = () => {
    const cursor = canvas.selectedStage;
    if (cursor) start(cursor);
  };
  back.onclick = toProject;
  const summary = byId('task-summary');
  summary.onclick = () => {
    if (!taskInfo.hidden) closePopups();
    else if (taskInfo.hasChildNodes()) openPanel(taskInfo, summary);
  };
  const tools = byId('guide-toggle');
  const brand = byId('help');
  const close = byId('guide-close');
  function closeGuide() {
    hidePanel(guide);
    (guide.dataset.anchor === 'brand' ? brand : tools).focus({ preventScroll: true });
  }
  function toggleGuide(anchor: 'tools' | 'brand') {
    if (!guide.hidden && guide.dataset.anchor === anchor) return closeGuide();
    guide.dataset.anchor = anchor;
    openPanel(guide, anchor === 'brand' ? brand : tools);
    guide.scrollTop = 0;
    close.focus({ preventScroll: true });
  }
  tools.onclick = () => toggleGuide('tools');
  brand.onclick = () => toggleGuide('brand');
  close.onclick = closeGuide;
  close.append(icon('close'));
  modulePanel.onclick = e => {
    const id = (e.target as Element).closest<HTMLElement>('[data-jump]')?.dataset.jump;
    if (id) canvas.inspect(id);
  };
  brand.append(icon('help'));
  byId('zoom-out').append(icon('minus'));
  byId('zoom-in').append(icon('plus'));
  byId('fit').prepend(icon('expand'));
  const toggle = byId('camera-toggle');
  toggle.append(icon('right'));
  function cameraLabels() {
    const expanded = toggle.getAttribute('aria-expanded') === 'true';
    toggle.setAttribute('aria-label', expanded
      ? t('收起镜头控件', 'Collapse camera controls') : t('展开镜头控件', 'Expand camera controls'));
    toggle.title = expanded ? t('收起右下角工具栏，腾出空间', 'Hide the bottom-right controls to make room')
      : t('显示右下角工具栏', 'Show the bottom-right controls');
  }
  toggle.onclick = () => {
    const open = toggle.getAttribute('aria-expanded') !== 'true';
    toggle.setAttribute('aria-expanded', String(open));
    cameraLabels();
  };
  const spot = byId('spotlight');
  spot.prepend(icon('spotlight'));
  function focusLabels() {
    const label = t('聚焦排障、方法与决策', 'Focus on issues, methods and decisions');
    spot.setAttribute('aria-label', label);
    spot.title = spot.getAttribute('aria-pressed') === 'true' ? t('恢复所有节点的亮度', 'Show all steps at full brightness')
      : t('淡化日常进展，突出问题、方法与决策', 'Dim routine updates to highlight issues, methods and decisions');
  }
  spot.onclick = () => {
    const on = byId('canvas-stage').classList.toggle('spotlight');
    spot.setAttribute('aria-pressed', String(on));
    focusLabels();
  };
  const theme = setupTheme();
  const sidebar = setupSidebar(() => { closePopups(); canvas.closeInspector(); });
  document.addEventListener('keydown', e => {
    if (e.isComposing || e.repeat || e.defaultPrevented || document.body.classList.contains('locked') ||
        document.querySelector('dialog[open]')) return;
    if (e.key === '?') {
      if (e.ctrlKey || e.metaKey || e.altKey || (e.target instanceof Element &&
          e.target.closest('input,textarea,select,[contenteditable],[role=textbox]'))) return;
      e.preventDefault();
      return toggleGuide('tools');
    }
    if (e.key !== 'Escape') return;
    if (!guide.hidden) return closeGuide();
    const more = document.querySelector('#replay-more[aria-expanded=true]');
    if (!typePanel.hidden) {
      closePopups();
      typeButton.focus();
    } else if (more) more.setAttribute('aria-expanded', 'false');
    else if (!modulePanel.hidden || !taskInfo.hidden || !drawer.inert) dismiss();
    else canvas.escape(toProject);
  });
  return (task?: Detail, map = false) => {
    theme();
    sidebar();
    cameraLabels();
    focusLabels();
    nodeTypes();
    if (map) return;
    if (task) liveLabels(task, seen(task));
    else emptyLabels();
    canvas.relocalize();
  };
}
