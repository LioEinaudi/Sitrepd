import type { StoredEvent, TaskState } from './types.js';
import { t } from './i18n.js';
import { stamp } from './timing.js';

export type Detail = TaskState & { events: StoredEvent[]; instance: string };
export type { TaskSummary as Summary } from './types.js';
type Child = string | Node | undefined | null | false;

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, css = '', ...children: Child[]) {
  const element = document.createElement(tag);
  if (css) element.className = css;
  for (const child of children) {
    if (typeof child === 'string' || child instanceof Node) element.append(child);
  }
  return element;
}

export function button(css: string, label: string, action: () => void, ...children: Child[]) {
  const btn = el('button', css, ...children);
  btn.type = 'button';
  btn.setAttribute('aria-label', label);
  btn.onclick = action;
  return btn;
}

const shapes = {
  robot: 'M12 3v4M9 3h3M5 7h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2ZM1 12v3m22-3v3M9 12v2m6-2v2m-5 3h4',
  sun: 'M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5',
  moon: 'M21 13A9 9 0 1 1 11 3a7 7 0 0 0 10 10Z',
  spotlight: 'M3 9V5q0-2 2-2h4m6 0h4q2 0 2 2v4m0 6v4q0 2-2 2h-4m-6 0H5q-2 0-2-2v-4M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0Z',
  map: 'm2 6 7-3 6 3 7-3v15l-7 3-6-3-7 3Zm7-3v15m6-12v15',
  diamond: 'M12 3 21 12 12 21 3 12Z',
  wrench: 'M21 7a6 6 0 0 1-8 7L6 21a2.1 2.1 0 0 1-3-3l7-7a6 6 0 0 1 7-8l-4 4 4 4Z',
  start: 'M6 3 20 12 6 21Z',
  attempt: 'M18 7a8 8 0 1 0 1 9M19 3v6h-6',
  sidebar: 'M3 6h18M3 12h18M3 18h18',
  pin: 'M14 3l7 7-2 2-2-1-4 5-1 4-8-8 4-1 5-4-1-2Z M8 16l-5 5',
  tick: 'M4 12l5 5L20 6',
  plus: 'M4 12h16M12 4v16',
  minus: 'M4 12h16',
  help: 'M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 0 1 19 0ZM9.4 9a2.6 2.6 0 1 1 4.3 2Q12 12 12 13.5M12 17v.1',
  back: 'M21 12H4m6-6-6 6 6 6',
  branch: 'M6 7v10m2 2h2a8 8 0 0 0 8-8V7M8 5a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm12 0a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM8 19a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z',
  expand: 'M4 10V4h6M14 4h6v6M20 14v6h-6m-4 0H4v-6',
  collapse: 'M10 4v6H4m10-6v6h6m0 4h-6v6m-4 0v-6H4',
  copy: 'M8 8h12v13H8zM4 16V3h11',
  filter: 'M3 6h18M6 12h12m-9 6h6',
  pulse: 'M2 12h5l3-8 4 16 3-8h5',
  ask: 'M21 12a9 9 0 0 1-9 9 9.5 9.5 0 0 1-4.2-1L3 21l1-4.8A9 9 0 1 1 21 12ZM9.5 9a2.5 2.5 0 1 1 4.2 1.9C12.4 12 12 12 12 13.5M12 16.5v.1',
  issue: 'M12 3 22 20H2L12 3ZM12 9v5m0 3v.1',
  down: 'm6 9 6 6 6-6',
  up: 'm6 15 6-6 6 6',
  right: 'm9 6 6 6-6 6',
  next: 'M3 12h17m-6-6 6 6-6 6',
  time: 'M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 1 1 19 0ZM12 6v6l4 2',
  options: 'M10 2h4l.6 2.6 2.2 1.3 2.6-.8 2 3.5-2 1.9V13l2 2-2 3.5-2.6-.8-2.2 1.3L14 22h-4l-.7-3-2.2-1.3-2.6.8-2-3.5 2-2v-2.5l-2-1.9 2-3.5 2.6.8 2.2-1.3L10 2ZM15.4 12a3.4 3.4 0 1 1-6.8 0 3.4 3.4 0 0 1 6.8 0Z',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 6 6',
  close: 'M6 6l12 12M6 18 18 6',
  check: 'M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 1 1 19 0ZM8 12l3 3 5-6',
  terminal: 'm4 6 6 6-6 6m8 0h8',
  split: 'M5 5v5a6 6 0 0 0 6 6h9m-4-4 4 4-4 4M5 20v-2M20 5h-4a6 6 0 0 0-5 3',
  stack: 'M3 5h18M3 12h18M3 19h18',
  eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  file: 'M5 3h10l4 4v14H5ZM9 11h6m-6 5h4M14 3v5h5',
  shield: 'm12 2 8 3v6q0 7-8 11-8-4-8-11V5ZM9 12l2 2 4-4',
  lock: 'M7 10V7a5 5 0 0 1 10 0v3M5 10h14v11H5zM12 14v3',
  inbox: 'M2 14 6 4h12l4 10v6H2Zm0 0h6l2 3h4l2-3h6',
};
export type Icon = keyof typeof shapes;

export function icon(name: Icon) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  path.setAttribute('d', shapes[name]);
  svg.append(path);
  return svg;
}

export const statuses = {
  get waiting() { return t('待我处理', 'Waiting'); },
  get running() { return t('进行中', 'Running'); },
  get done() { return t('已完成', 'Done'); },
  get failed() { return t('已失败', 'Failed'); },
  get cancelled() { return t('已取消', 'Cancelled'); },
};
export const types = {
  get start() { return t('开始', 'Start'); },
  get progress() { return t('成果', 'Progress'); },
  get problem() { return t('问题', 'Issue'); },
  get method() { return t('方法', 'Method'); },
  get resolve() { return t('修复', 'Fix'); },
  get ask() { return t('提问', 'Question'); },
  get answer() { return t('答复', 'Answer'); },
  get decision() { return t('决策', 'Decision'); },
  get finish() { return t('结束', 'Finish'); },
};

export function time(iso: string, year = false) {
  const node = el('time', '', stamp(iso, year));
  node.dateTime = iso;
  node.title = new Date(iso).toLocaleString(t('zh-CN', 'en-US'));
  return node;
}

export function label(e: StoredEvent) {
  return e.type === 'finish' ? el('span', 'tag ' + e.result, statuses[e.result]) : el('span', 'tag ' + e.type, types[e.type]);
}

export function record(e: StoredEvent) {
  const row = el('button', 'record',
    el('span', 'line meta', label(e), el('span', 'mono', '#' + e.seq), time(e.received_at), icon('right')),
    el('span', '', e.text));
  row.dataset.jump = e.event_id;
  return row;
}
