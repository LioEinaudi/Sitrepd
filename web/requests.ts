import { defineModule } from './modules.js';
import { el, record } from './ui.js';

export const requests = defineModule({
  id: 'requests', title: '问答', icon: 'ask',
  select({ task: { events, pending_ask } }) {
    const answers = new Map(events.filter(e => e.type === 'answer').map(e => [e.ref, e]));
    return { pending_ask, rows: events.filter(e => e.type === 'ask').map(ask => ({ ask, answer: answers.get(ask.event_id) })) };
  },
  render({ pending_ask, rows }) {
    return {
      badge: pending_ask ? '待答' : String(rows.length),
      summary: el('p', 'muted', pending_ask ? '请在原会话中答复' : rows.length ? '无待答事项' : '暂无问答'),
      history: () => el('div', 'history', ...rows.map(({ ask, answer }) =>
        el('div', 'pair', record(ask), answer ? record(answer) :
          el('p', 'muted', pending_ask?.event_id === ask.event_id ? '等待答复' : '结束时未答复')))),
    };
  },
});
