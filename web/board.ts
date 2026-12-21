import { TreeCanvas } from './canvas.js';
import { t } from './i18n.js';
import { markRead, modules, seen, setupPreferences, setupSidebar, setupTheme } from './preferences.js';
import { el, icon, button, statuses, time, type Detail, type Summary } from './ui.js';

const byId = (id: string) => document.getElementById(id)!;
const drawer = byId('sidebar');
const modulePanel = byId('hud-panel');
const taskInfo = byId('task-popover');
const guide = byId('guide');
const empty = byId('empty');
const unread = byId('unread');
const back = byId('project-back');
const canvas = new TreeCanvas(dismiss);
let loading = true;

function closePopups() {
  for (const panel of [taskInfo, guide, modulePanel]) {
    panel.hidden = true;
    document.querySelectorAll(`[aria-controls="${panel.id}"]`).forEach(b => b.setAttribute('aria-expanded', 'false'));
  }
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

function dock(task: Detail, read: number) {
  const active = modulePanel.dataset.active;
  const scroll = modulePanel.scrollTop;
  const controls = modules().filter(m => m.visible).map(mod => {
    const content = mod.card({ task, seen: read });
    const title = mod.title();
    const trigger = button('pill module', title, () => {
      if (modulePanel.dataset.active === mod.id) closePopups();
      else {
        openPanel(modulePanel, trigger);
        populate();
      }
    }, icon(mod.icon), el('span', 'module-name', title), content.badge && el('span', 'mono', content.badge));
    trigger.dataset.module = mod.id;
    trigger.setAttribute('aria-controls', modulePanel.id);
    trigger.setAttribute('aria-expanded', String(active === mod.id));
    trigger.title = title;
    function populate() {
      modulePanel.dataset.active = mod.id;
      modulePanel.replaceChildren(
        el('div', 'panel-title line', icon(mod.icon), el('h2', '', title), content.actions,
          button('dismiss', t('收起', 'Close ') + title, closePopups, icon('close'))),
        content.summary, ...(content.history ? [content.history()] : []));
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

export function renderProject(tasks: Summary[], open: (id: string) => void) {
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
    el('p', 'muted', t('点击任务进入执行画布，右键或点预览查看摘要。', 'Click a task to open its execution canvas. Right-click or use the eye to preview it.')));

  function preview(id: string) {
    const task = tasks.find(row => row.task_id === id);
    if (!task) return closePopups();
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
      button('primary', t('进入画布', 'Open canvas'), () => open(id), t('进入画布', 'Open canvas'), icon('next')));
  }
  canvas.showProject(tasks, open, id => {
    dismiss();
    preview(id);
  });
  if (modulePanel.dataset.preview) preview(modulePanel.dataset.preview);
}

function taskLabels(task: Detail, read: number) {
  byId('task-summary').title = t('任务详情', 'Task details');
  byId('canvas-stage').setAttribute('aria-label', t('任务执行画布', 'Execution Canvas'));
  back.hidden = !task.project;
  if (task.project) {
    back.title = t('返回项目任务树 · ', 'Back to task map · ') + task.project;
    back.setAttribute('aria-label', back.title);
    back.replaceChildren(icon('back'), el('span', '', task.project));
  }
  const count = task.version - read;
  unread.textContent = `+${count} ${t('新节点', 'new')} ✓`;
  unread.setAttribute('aria-label', t(`标为已读，${count} 个新节点`, `Mark as read, ${count} new`));
  unread.hidden = !count;
  const scroll = taskInfo.scrollTop;
  taskInfo.replaceChildren(
    el('div', 'line', el('b', 'mono', task.task_id), el('span', task.status, statuses[task.status])),
    el('p', '', task.goal),
    task.next && task.status === 'running' ? el('p', '', t('下一步　', 'Next step · ') + task.next) : '',
    task.pending_ask ? el('p', 'pending', task.pending_ask.text + t(' · 请在原会话答复', ' · Reply in the original session')) : '',
    el('p', 'muted', t('Agent 自报 · 最后汇报 ', 'Agent reports · Last report '), time(task.updated_at)));
  taskInfo.scrollTop = scroll;
  byId('silent').replaceChildren(icon('time'), t('状态未知，最后汇报于 ', 'Status unknown. Last report at '), time(task.updated_at));
  dock(task, read);
}

export function renderBoard(task: Detail, update: () => void, reset = false) {
  const read = seen(task);
  empty.hidden = true;
  canvas.show(task, read, reset);
  byId('task-name').replaceChildren(el('i', 'dot ' + task.status), el('b', 'mono', task.task_id),
    el('span', 'goal', task.goal));
  // Bind to the rendered snapshot, never the possibly newer index in flight.
  unread.onclick = () => { markRead(task); update(); };
  taskLabels(task, read);
}

export function setupBoard(update: () => void, toProject: () => void) {
  back.onclick = toProject;
  for (const [toggle, panel] of [[byId('help'), guide], [byId('task-summary'), taskInfo]]) {
    toggle.onclick = () => {
      if (!panel.hidden) closePopups();
      else if (panel.hasChildNodes()) openPanel(panel, toggle);
    };
  }
  modulePanel.onclick = e => {
    const id = (e.target as Element).closest<HTMLElement>('[data-jump]')?.dataset.jump;
    if (id) canvas.inspect(id);
  };
  byId('help').append(icon('help'));
  byId('zoom-out').append(icon('minus'));
  byId('zoom-in').append(icon('plus'));
  byId('fit').prepend(icon('expand'));
  const toggle = byId('camera-toggle');
  toggle.append(icon('right'));
  function cameraLabels() {
    toggle.title = toggle.getAttribute('aria-expanded') === 'true'
      ? t('收起镜头控件', 'Collapse camera controls') : t('展开镜头控件', 'Expand camera controls');
    toggle.setAttribute('aria-label', toggle.title);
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
    spot.title = spot.getAttribute('aria-pressed') === 'true' ? t('取消聚焦', 'Turn off focus') : label;
  }
  spot.onclick = () => {
    const on = byId('canvas-stage').classList.toggle('spotlight');
    spot.setAttribute('aria-pressed', String(on));
    focusLabels();
  };
  const theme = setupTheme();
  const sidebar = setupSidebar(() => { closePopups(); canvas.closeInspector(); });
  const preferences = setupPreferences(update);
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || e.isComposing || e.repeat || e.defaultPrevented || document.querySelector('dialog[open]')) return;
    if (!modulePanel.hidden || !taskInfo.hidden || !guide.hidden || !drawer.inert) dismiss();
    else canvas.escape(toProject);
  });
  return (task?: Detail, map = false) => {
    theme();
    sidebar();
    preferences();
    cameraLabels();
    focusLabels();
    if (map) return; // The project map is rendered from the list without fetching details.
    if (task) taskLabels(task, seen(task));
    else emptyLabels();
    canvas.relocalize();
  };
}
