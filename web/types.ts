// Protocol v1 wire types. Runtime validation and transitions live in Rust.
export type Outcome = 'adopted' | 'dropped';
export type FinishResult = 'done' | 'failed' | 'cancelled';
export type TaskStatus = 'running' | 'waiting' | FinishResult;

type ReportFields = {
  v: 1;
  task_id: string;
  event_id: string;
  actor: string;
  session?: string;
  subtopic?: string;
  base_version: number;
  text: string;
  detail?: string;
  files?: string[];
};

type FollowUp = { parent_id?: string };
type Branch = FollowUp & { subagent?: string; outcome?: Outcome; next: string };
export type ReportEvent = ReportFields & (
  | { type: 'start'; next: string; project?: string; parent_task?: string }
  | (Branch & { type: 'progress' })
  | (Branch & { type: 'problem' })
  | (Branch & { type: 'method' })
  | (Branch & { type: 'decision' })
  | (Branch & { type: 'resolve'; ref: string; evidence: string })
  | (FollowUp & { type: 'ask'; next: string })
  | (FollowUp & { type: 'answer'; next: string; ref: string })
  | (FollowUp & { type: 'finish'; result: FinishResult; evidence?: string })
);
export type EventType = ReportEvent['type'];
export type StoredEvent = ReportEvent & { seq: number; received_at: string };

export interface ProblemCounts {
  open: number;
  closed: number;
}

export interface SubagentState {
  event_id: string;
  seq: number;
  actor: string;
  text: string;
  next: string;
  outcome?: Outcome;
  updated_at: string;
}

export interface TaskState {
  task_id: string;
  project?: string;
  parent_task?: string;
  subtopic?: string;
  subagent_states?: Record<string, SubagentState>;
  stage_count?: number;
  problem_counts?: ProblemCounts;
  version: number;
  goal: string;
  actor: string;
  status: TaskStatus;
  next: string | null;
  started_at: string;
  updated_at: string;
  open_problems: StoredEvent[];
  pending_ask: StoredEvent | null;
  last_event: StoredEvent;
}

export type TaskSummary = Pick<TaskState,
  'task_id' | 'project' | 'parent_task' | 'goal' | 'actor' | 'status' | 'version' | 'started_at' | 'updated_at' | 'next'
> & {
  stage_count: number;
  open_problems: number;
  closed_problems: number;
  evidence?: string;
};

export interface Receipt {
  task_id: string;
  event_id: string;
  seq: number;
  version: number;
  duplicate: boolean;
}
