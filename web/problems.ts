import { defineModule } from './modules.js';
import { el, record } from './ui.js';

export const problems = defineModule({
  id: 'problems', title: '问题', icon: 'issue',
  select({ task: { events, open_problems } }) {
    const fixes = new Map(events.filter(e => e.type === 'resolve').map(e => [e.ref, e]));
    const rows = events.filter(e => e.type === 'problem').map(problem => ({ problem, fix: fixes.get(problem.event_id) }));
    return { rows, open: open_problems.length };
  },
  render({ rows, open }) {
    return {
      badge: `${open}/${rows.length}`,
      summary: el('p', 'muted', rows.length ? `未解决 ${open} · 已解决 ${rows.length - open}` : '暂无问题'),
      history: () => el('div', 'history', ...rows.map(({ problem, fix }) =>
        el('div', 'pair', el('b', fix ? '' : 'fault', fix ? '已解决' : '未解决'), record(problem), fix && record(fix)))),
    };
  },
});
