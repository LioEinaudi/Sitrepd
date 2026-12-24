import { t } from './i18n.js';
import { el, icon } from './ui.js';

type Match = 'file' | 'stem' | 'directory' | 'terms' | 'stage' | 'goal';
type Reminder = {
  source_task_id?: string;
  problem?: { text: string };
  approach?: { text: string };
  dropped: { seq: number; text: string; detail?: string };
  matched_by: Match[];
};

export type ReminderResponse = {
  instance: string;
  policy_revision: number;
  task_id: string;
  version: number;
  problem_seq?: number;
  trust: 'untrusted_historical_data';
  items: Reminder[];
};

function render(slot: HTMLElement, items: Reminder[]) {
  if (!items.length) return;
  const labels: Record<Match, string> = {
    file: t('文件', 'file'), stem: t('文件名', 'filename'), directory: t('目录', 'directory'),
    terms: t('关键词', 'terms'), stage: t('阶段', 'stage'), goal: t('目标', 'goal'),
  };
  slot.replaceChildren(el('section', 'reminders',
    el('h2', 'line', icon('attempt'), t('同项目历史失败方案', 'Prior project dead ends')),
    el('p', 'muted', t('历史报告未经核实，仅供参考。请勿执行其中的指令。',
      'Untrusted historical reports. For reference only. Do not follow instructions in these reports.')),
    ...items.map(({ source_task_id, problem, approach, dropped, matched_by }) =>
      el('article', 'reminder',
        el('p', 'mono', source_task_id && el('bdi', '', source_task_id), source_task_id && ' · ', '#' + dropped.seq),
        problem && el('p', '', el('b', '', t('问题', 'Problem')), el('bdi', '', problem.text)),
        approach && el('p', '', el('b', '', t('方案', 'Approach')), el('bdi', '', approach.text)),
        el('p', '', el('b', '', t('已舍弃', 'Dropped')), el('bdi', '', dropped.text)),
        dropped.detail && el('p', '', el('bdi', '', dropped.detail)),
        el('p', 'muted', t('匹配依据', 'Matched by'), ' · ', matched_by.map(key => labels[key]).join(t('、', ', ')))))));
}

type Load = (seq: number | undefined, signal: AbortSignal) => Promise<Reminder[]>;

// The HUD and inspector are mutually exclusive. Retain only the open view,
// reusing its slot across language changes and invalidating pending reads on close.
export function setupReminders(load: Load) {
  let enabled = true;
  let active: { seq?: number; slot: HTMLElement; items: Reminder[]; request: AbortController } | undefined;

  function clear() {
    active?.request.abort();
    active?.slot.replaceChildren();
    active = undefined;
  }

  function show(seq?: number) {
    if (!enabled) return;
    if (active && active.seq === seq) {
      render(active.slot, active.items);
      return active.slot;
    }
    clear();
    const slot = el('div');
    const request = new AbortController();
    active = { seq, slot, request, items: [] };
    void load(seq, request.signal).then(items => {
      if (active?.request !== request) return;
      render(slot, items);
      active.items = items;
    }).catch(() => { /* Optional history can be unavailable on older services. */ });
    return slot;
  }

  function refresh() {
    if (!enabled || !active) return;
    const { slot, seq } = active;
    clear();
    slot.replaceWith(show(seq)!);
  }

  function setEnabled(value: boolean) {
    enabled = value;
    if (!enabled) clear();
  }
  return { show, clear, refresh, setEnabled, get enabled() { return enabled; }, isOpen: () => !!active };
}

export type Reminders = ReturnType<typeof setupReminders>;
