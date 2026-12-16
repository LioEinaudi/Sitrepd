import { t } from './i18n.js';
import { defineModule } from './modules.js';
import { el, record } from './ui.js';

export const requests = defineModule({
  id: 'requests', title: () => t('问答', 'Q&A'), icon: 'ask',
  select({ task: { events, pending_ask } }) {
    const answers = new Map(events.filter(e => e.type === 'answer').map(e => [e.ref, e]));
    return { pending_ask, rows: events.filter(e => e.type === 'ask').map(ask => ({ ask, answer: answers.get(ask.event_id) })) };
  },
  render({ pending_ask, rows }) {
    return {
      badge: pending_ask ? t('待答', 'Pending') : String(rows.length),
      summary: el('p', 'muted', pending_ask ? t('请在原会话中答复', 'Reply in the original session')
        : rows.length ? t('无待答事项', 'No pending questions') : t('暂无问答', 'No questions yet')),
      history: () => el('div', 'history', ...rows.map(({ ask, answer }) =>
        el('div', 'pair', record(ask), answer ? record(answer) :
          el('p', 'muted', pending_ask?.event_id === ask.event_id
            ? t('等待答复', 'Awaiting reply') : t('结束时未答复', 'No reply before the task ended'))))),
    };
  },
});
