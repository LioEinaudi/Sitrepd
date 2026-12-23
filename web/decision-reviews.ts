import { t } from './i18n.js';
import type { Detail } from './ui.js';

const reasons = ['replacement_report', 'later_problem', 'file_change'] as const;
const matches = ['link', 'file', 'stage', 'topic'];
export type DecisionReview = {
  seq: number;
  reason: typeof reasons[number];
  scope: 'task' | 'project';
  evidence_seq?: number;
  matched_by: string[];
};
export type ReviewMap = ReadonlyMap<number, DecisionReview>;
export type ReviewResponse = {
  instance: string; policy_revision: number; task_id: string; version: number;
  trust: 'untrusted_historical_data'; bounded: true; items: DecisionReview[];
};

export const reviewLabel = () => t('待复核', 'Needs review');
export function explanation({ scope, reason }: DecisionReview) {
  const project = scope === 'project';
  switch (reason) {
    case 'replacement_report': return project
      ? t('同项目后续任务记录了可能替代此决策的新决策。', 'A later task in this project reported a decision that may replace this one.')
      : t('本任务后续记录了可能替代此决策的新决策。', 'A later decision in this task may replace this one.');
    case 'later_problem': return project
      ? t('同项目后续任务报告了相关问题。', 'A later task in this project reported a related problem.')
      : t('本任务后续报告了相关问题。', 'A related problem was reported later in this task.');
    case 'file_change': return project
      ? t('同项目后续任务报告了关联文件变更。', 'A later task in this project reported a change to an associated file.')
      : t('本任务后续报告了关联文件变更。', 'A later report in this task indicated a change to an associated file.');
  }
}

function valid(data: ReviewResponse, task: Detail, revision: string) {
  if (!data || Object.keys(data).length !== 7 || data.instance !== task.instance ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(data.instance) ||
      data.task_id !== task.task_id || data.version !== task.version || !Number.isSafeInteger(data.version) || data.bounded !== true ||
      !Number.isSafeInteger(data.policy_revision) || data.policy_revision < 0 || String(data.policy_revision) !== revision ||
      data.trust !== 'untrusted_historical_data' || !Array.isArray(data.items) || data.items.length > 64) return false;
  let previous = 0;
  for (const item of data.items) {
    if (!item || !Number.isSafeInteger(item.seq) || item.seq <= previous ||
        task.events[item.seq - 1]?.type !== 'decision' || !reasons.includes(item.reason) ||
        !Array.isArray(item.matched_by) || !item.matched_by.length) return false;
    if (item.scope === 'task') {
      const evidence = item.evidence_seq;
      if (Object.keys(item).length !== 5 || evidence === undefined || !Number.isSafeInteger(evidence) ||
          evidence <= item.seq || evidence > task.version) return false;
    } else if (item.scope !== 'project' || !task.project || Object.keys(item).length !== 4) return false;
    let last = -1;
    for (const match of item.matched_by) {
      const index = matches.indexOf(match);
      if (index <= last) return false;
      last = index;
    }
    previous = item.seq;
  }
  return true;
}

type Load = (task: Detail, signal: AbortSignal) => Promise<{ data: ReviewResponse; revision: string | null }>;

// The HUD and inspector share a single live batch. The request object also
// identifies its generation when a sibling changes without a target receipt.
export function setupDecisionReviews(load: Load, paint: (items: ReviewMap) => void) {
  const items = new Map<number, DecisionReview>();
  let request: AbortController | undefined;
  let snapshot: { task: Detail; revision: string } | undefined;

  function clear() {
    request?.abort();
    snapshot = undefined;
    request = undefined;
    if (items.size) {
      items.clear();
      paint(items);
    }
  }

  function bind(task: Detail, revision: string | null) {
    clear();
    if (revision !== null && task.events.some(event => event.type === 'decision')) snapshot = { task, revision };
  }

  function show(): ReviewMap {
    if (snapshot && !request) {
      const { task, revision } = snapshot;
      const token = new AbortController();
      request = token;
      void load(task, token.signal).then(result => {
        if (request !== token || token.signal.aborted || result.revision !== revision ||
            !valid(result.data, task, revision)) return;
        for (const item of result.data.items) items.set(item.seq, item);
        if (items.size) paint(items);
      }).catch(() => { /* Older services may omit this optional projection. */ });
    }
    return items;
  }

  return { show, bind, clear };
}

export type DecisionReviews = ReturnType<typeof setupDecisionReviews>;
