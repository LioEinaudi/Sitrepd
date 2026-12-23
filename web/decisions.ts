import { t } from './i18n.js';
import { reviewLabel, type ReviewMap } from './decision-reviews.js';
import { defineModule } from './modules.js';
import { el, record } from './ui.js';

function count(size: number) {
  if (!size) return;
  const suffix = el('span', 'review-count', ' · ⚠ ' + size);
  suffix.title = reviewLabel() + ' · ' + size;
  return suffix;
}

function mark(row: HTMLElement, items: ReviewMap) {
  row.querySelector('.review-pill')?.remove();
  if (items.has(Number(row.dataset.decision))) row.append(el('span', 'review-pill', reviewLabel()));
}

// Patch the open history in place to keep its scroll position and focused row.
export function paintDecisions(items: ReviewMap) {
  const badge = document.querySelector('#modules .decision-count');
  badge?.querySelector('.review-count')?.remove();
  const suffix = count(items.size);
  if (suffix) badge?.append(suffix);
  for (const row of document.querySelectorAll<HTMLElement>('#hud-panel [data-decision]')) mark(row, items);
}

export const decisions = defineModule({
  id: 'decisions', title: () => t('决策记录', 'Decisions'), icon: 'split',
  select: ({ task, reviews }) => ({ rows: task.events.filter(e => e.type === 'decision'), items: reviews?.show() }),
  render: ({ rows, items }) => ({
    summary: el('p', 'muted', rows.length ? t('点击记录定位节点', 'Click a record to locate its node') : t('暂无决策', 'No decisions yet')),
    badge: el('span', 'decision-count', String(rows.length), items && count(items.size)),
    history: rows.length ? () => el('div', 'history', ...rows.map(event => {
      const row = record(event);
      if (items) {
        row.dataset.decision = String(event.seq);
        mark(row, items);
      }
      return row;
    })) : undefined,
  }),
});
