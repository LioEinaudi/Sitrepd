import { t } from './i18n.js';
import { defineModule } from './modules.js';
import { el, record } from './ui.js';

export const decisions = defineModule({
  id: 'decisions', title: () => t('决策记录', 'Decisions'), icon: 'split',
  select: ({ task }) => task.events.filter(e => e.type === 'decision'),
  render: rows => ({
    summary: el('p', 'muted', rows.length ? t('点击记录定位节点', 'Click a record to locate its node') : t('暂无决策', 'No decisions yet')),
    badge: String(rows.length),
    history: rows.length ? () => el('div', 'history', ...rows.map(record)) : undefined,
  }),
});
