import { t } from './i18n.js';
import { defineModule } from './modules.js';
import { el, record } from './ui.js';

export const problems = defineModule({
  id: 'problems', title: () => t('问题', 'Problems'), icon: 'issue',
  select({ task: { events, open_problems } }) {
    const fixes = new Map(events.filter(e => e.type === 'resolve').map(e => [e.ref, e]));
    const rows = events.filter(e => e.type === 'problem').map(problem => ({ problem, fix: fixes.get(problem.event_id) }));
    return { rows, open: open_problems.length };
  },
  render({ rows, open }) {
    return {
      badge: `${open}/${rows.length}`,
      summary: el('p', 'muted', rows.length
        ? t(`未解决 ${open} · 已解决 ${rows.length - open}`, `Open ${open} · Resolved ${rows.length - open}`)
        : t('暂无问题', 'No problems yet')),
      history: reminders => el('div', 'history', ...rows.map(({ problem, fix }) =>
        el('div', 'pair', el('b', fix ? '' : 'fault', fix ? t('已解决', 'Resolved') : t('未解决', 'Open')),
          record(problem), fix && record(fix))), reminders?.()),
    };
  },
});
