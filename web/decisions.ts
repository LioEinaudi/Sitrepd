import { defineModule } from './modules.js';
import { el, record } from './ui.js';

export const decisions = defineModule({
  id: 'decisions', title: '决策记录', icon: 'split',
  select: ({ task }) => task.events.filter(e => e.type === 'decision'),
  render: rows => ({
    summary: el('p', 'muted', rows.length ? '点击记录定位节点' : '暂无决策'),
    badge: String(rows.length),
    history: rows.length ? () => el('div', 'history', ...rows.map(record)) : undefined,
  }),
});
