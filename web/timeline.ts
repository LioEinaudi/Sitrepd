import type { StoredEvent, SubagentState } from './types.js';
import type { Detail } from './ui.js';

export type PlaybackSpeed = 0.5 | 1 | 2 | 4;
export type PacingMode = 'event' | 'realtime';
export interface ReplaySettings {
  speed: PlaybackSpeed;
  pacing: PacingMode;
  skipIdle: boolean;
}
export interface ReplayState extends ReplaySettings {
  cursor: number;
  horizon: number;
  playing: boolean;
}
export interface Transition {
  delayMs: number;
  skippedIdleMs: number;
}

// Store one reference to the main report and scalar counters per receipt.
// The pending ask, status, actor and next step all derive from that report.
export function createTimeline(events: StoredEvent[], instance = '') {
  let main = events[0];
  let subtopic: string | undefined, stage: string | undefined;
  let stages = 0, open = 0, closed = 0, decisions = 0, questions = 0;
  const meta = events.map(event => {
    const branch = 'subagent' in event && event.subagent;
    const name = event.subtopic ?? event.session;
    // Older receipts could label task controls as branches. They still
    // changed status, but their branch labels did not move the main phase.
    if (event.type === 'ask' || event.type === 'answer' || event.type === 'finish' || !branch) {
      main = event;
    }
    if (!branch) subtopic = name ?? subtopic;
    // An attached main report can name a phase without starting a new frame.
    if (!branch && !('parent_id' in event && event.parent_id) && !('ref' in event)) {
      const frame = name ?? '默认阶段';
      if (stage !== frame) stages++;
      stage = frame;
    }
    switch (event.type) {
      case 'decision': decisions++; break;
      case 'ask': questions++; break;
      case 'problem': open++; break;
      case 'resolve': open--; closed++; break;
    }
    return { main, subtopic, stages, open, closed, decisions, questions, time: Date.parse(event.received_at) };
  });
  return { events: events.slice(), instance, meta };
}

export type Timeline = ReturnType<typeof createTimeline>;

// Ordinary ticks only need these fields and the module counters in meta.
export function summaryAt({ instance, events, meta }: Timeline, cursor: number) {
  const first = events[0], last = events[cursor - 1];
  if (!last || first.type !== 'start') throw new RangeError('Invalid replay prefix');
  const { main, subtopic, stages, open, closed } = meta[cursor - 1];
  return {
    instance, task_id: first.task_id, goal: first.text, started_at: first.received_at,
    ...(first.project && { project: first.project }),
    ...(first.parent_task && { parent_task: first.parent_task }),
    ...(subtopic && { subtopic }),
    stage_count: stages, problem_counts: { open, closed },
    version: cursor, last_event: last, updated_at: last.received_at,
    actor: main.actor, next: main.type === 'finish' ? null : main.next,
    status: main.type === 'finish' ? main.result : main.type === 'ask' ? 'waiting' : 'running',
    pending_ask: main.type === 'ask' ? main : null,
  } satisfies Omit<Detail, 'events' | 'open_problems' | 'subagent_states'>;
}

// Materialize lists only for consumers such as the open module history.
export function projectAt(timeline: Timeline, cursor: number): Detail {
  const summary = summaryAt(timeline, cursor);
  const events = timeline.events.slice(0, cursor);
  const problems = new Map<string, StoredEvent>();
  const agents = new Map<string, SubagentState>();
  for (const event of events) {
    if (event.type === 'problem') problems.set(event.event_id, event);
    if (event.type === 'resolve') problems.delete(event.ref);
    if ('next' in event && 'subagent' in event && event.subagent) {
      const { event_id, seq, actor, text, next, received_at } = event;
      const outcome = event.outcome ?? (event.type === 'resolve' ? 'adopted' : undefined);
      agents.set(event.subagent, {
        event_id, seq, actor, text, next, updated_at: received_at, ...(outcome && { outcome }),
      });
    }
  }
  return {
    ...summary, events, open_problems: [...problems.values()],
    ...(agents.size && { subagent_states: Object.fromEntries(agents) }),
  };
}

// Cursor k is inclusive. The transition leads from receipt k to k + 1.
export function transitionAt({ meta }: Timeline, cursor: number, settings: ReplaySettings): Transition {
  if (cursor < 1 || cursor >= meta.length) return { delayMs: 0, skippedIdleMs: 0 };
  const raw = meta[cursor].time - meta[cursor - 1].time;
  const gap = Number.isFinite(raw) ? Math.max(0, raw) : 900;
  const realtime = settings.pacing === 'realtime';
  const skip = realtime && settings.skipIdle && gap > 10_000;
  const delay = realtime ? (skip ? 700 : gap) : 900;
  return { delayMs: delay / settings.speed, skippedIdleMs: skip ? gap : 0 };
}

export function initialState(horizon: number, cursor = 1): ReplayState {
  return seek({ horizon, cursor, playing: false, speed: 1, pacing: 'event', skipIdle: true }, cursor);
}

export function seek(state: ReplayState, cursor: number): ReplayState {
  return { ...state, cursor: Math.min(state.horizon, Math.max(1, Math.trunc(cursor))), playing: false };
}

export function step(state: ReplayState, direction: -1 | 1) {
  return seek(state, state.cursor + direction);
}

export function play(state: ReplayState): ReplayState {
  if (state.horizon <= 1) return pause(state);
  return { ...state, cursor: state.cursor === state.horizon ? 1 : state.cursor, playing: true };
}

export function pause(state: ReplayState): ReplayState {
  return { ...state, playing: false };
}
