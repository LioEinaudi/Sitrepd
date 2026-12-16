import { z } from 'zod';

export const MAX_BYTES = 16_384;

export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly version?: number,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const idSchema = z.string().regex(/^(?!\.{1,2}$)[A-Za-z0-9._:-]{1,128}$/);
export const versionSchema = z.number().int().nonnegative().safe();
export const getTaskSchema = z.object({
  task_id: idSchema,
  after_seq: versionSchema.optional(),
}).strict();

// Preserve the submitted text. Whitespace-only content cannot stand in for a report.
const shortText = (limit: number) => z.string().max(limit).regex(/\S/);
export const actorSchema = shortText(64);
export const projectSchema = shortText(64);
export const textSchema = shortText(1000);
const common = {
  v: z.literal(1),
  task_id: idSchema,
  event_id: idSchema,
  actor: actorSchema,
  session: idSchema.optional(),
  subtopic: shortText(64).optional(),
  base_version: versionSchema,
  text: textSchema,
  detail: shortText(4000).optional(),
  files: z.array(shortText(256)).max(20).optional(),
};
// Preserve the original schema order for byte-identical legacy v1 retries.
const followup = { ...common, parent_id: idSchema.optional() };
const branch = {
  ...followup, subagent: shortText(64).optional(), next: textSchema,
  outcome: z.enum(['adopted', 'dropped']).optional(),
};

export const eventSchema = z.discriminatedUnion('type', [
  z.object({
    ...common, next: textSchema, type: z.literal('start'),
    project: projectSchema.optional(), parent_task: idSchema.optional(),
  }).strict(),
  z.object({ ...branch, type: z.literal('progress') }).strict(),
  z.object({ ...branch, type: z.literal('problem') }).strict(),
  z.object({ ...branch, type: z.literal('resolve'), ref: idSchema, evidence: textSchema }).strict(),
  z.object({ ...branch, type: z.literal('decision') }).strict(),
  z.object({ ...followup, next: textSchema, type: z.literal('ask') }).strict(),
  z.object({ ...followup, next: textSchema, type: z.literal('answer'), ref: idSchema }).strict(),
  z.object({
    ...followup,
    type: z.literal('finish'),
    result: z.enum(['done', 'failed', 'cancelled']),
    evidence: textSchema.optional(),
  }).strict(),
]).refine(
  (event) => event.type !== 'finish' || event.result !== 'done' || event.evidence !== undefined,
  { path: ['evidence'], message: 'done 必须提供验证依据' },
);

export type ReportEvent = z.infer<typeof eventSchema>;
export type StoredEvent = ReportEvent & { seq: number; received_at: string };

export const subagentStateSchema = z.object({
  event_id: idSchema, seq: versionSchema, actor: actorSchema, text: textSchema,
  next: textSchema, outcome: branch.outcome, updated_at: z.string(),
});

export function subagentState(event: Extract<StoredEvent, { subagent?: string }>) {
  const { event_id, seq, actor, text, next, received_at } = event;
  const outcome = event.outcome ?? (event.type === 'resolve' ? 'adopted' : undefined);
  return { event_id, seq, actor, text, next, ...(outcome && { outcome }), updated_at: received_at };
}

export interface TaskState {
  task_id: string;
  project?: string;
  parent_task?: string;
  subtopic?: string;
  subagent_states?: Record<string, z.infer<typeof subagentStateSchema>>;
  stage_count?: number;
  problem_counts?: { open: number; closed: number };
  version: number;
  goal: string;
  actor: string;
  status: 'running' | 'waiting' | 'done' | 'failed' | 'cancelled';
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

export function assertMainControl(input: unknown): void {
  if (input && typeof input === 'object' && 'type' in input &&
      (input.type === 'finish' || input.type === 'ask' || input.type === 'answer') &&
      'subagent' in input && input.subagent !== undefined) {
    throw new AppError(403, 'SUBAGENT_FORBIDDEN', '子 Agent 不能直接结束主任务或变更主任务待答状态，请提交分支进展并由主 Agent 汇总');
  }
}

export function parseEvent(input: unknown): ReportEvent {
  assertMainControl(input);
  if (input && typeof input === 'object' && 'v' in input && input.v !== undefined && input.v !== 1) {
    throw new AppError(400, 'UNSUPPORTED_VERSION', '仅支持协议 v=1');
  }
  const parsed = eventSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const field = issue.path[0];
    const message = field ? `请检查字段 ${field} 的类型、长度或取值` : '事件格式错误或包含不允许的字段';
    throw new AppError(400, 'INVALID_EVENT', message);
  }
  if (Buffer.byteLength(JSON.stringify(parsed.data)) > MAX_BYTES) {
    throw new AppError(413, 'PAYLOAD_TOO_LARGE', '单条简报不能超过 16 KiB');
  }
  return parsed.data;
}

// Called only for new IDs, after the transaction has checked base_version.
export function advance(previous: TaskState | undefined, event: StoredEvent): TaskState {
  assertMainControl(event);
  if (!previous && event.type !== 'start') {
    throw new AppError(404, 'TASK_NOT_FOUND', '请先使用 start 创建任务');
  }
  if (previous) {
    if (previous.status !== 'running' && previous.status !== 'waiting') {
      throw new AppError(409, 'TASK_ENDED', '已结束的任务不能追加简报');
    }
    if (event.type === 'start') {
      throw new AppError(409, 'TASK_EXISTS', '任务已创建，请使用新的 task_id 或同步已有任务');
    }
    if (previous.status === 'waiting' && event.type !== 'answer' &&
        !(event.type === 'finish' && event.result !== 'done')) {
      throw new AppError(409, 'WAITING_FOR_ANSWER', '待答期间只可答复、失败或取消');
    }
  }

  let open = previous?.open_problems ?? [];
  if (event.type === 'answer' && previous?.pending_ask?.event_id !== event.ref) {
    throw new AppError(409, 'INVALID_REF', 'ref 必须指向当前待答的 ask');
  }
  if (event.type === 'problem') open = [...open, event];
  if (event.type === 'resolve') {
    const remaining = open.filter((problem) => problem.event_id !== event.ref);
    if (remaining.length === open.length) {
      throw new AppError(409, 'INVALID_REF', 'ref 必须指向本任务尚未解决的 problem');
    }
    open = remaining;
  }
  if (event.type === 'finish' && event.result === 'done' && open.length) {
    throw new AppError(409, 'OPEN_PROBLEMS', '尚有未解决的问题，不能标为完成');
  }

  const isSubagent = 'subagent' in event && !!event.subagent;
  return {
    task_id: event.task_id,
    project: event.type === 'start' ? event.project : previous?.project,
    parent_task: event.type === 'start' ? event.parent_task : previous?.parent_task,
    version: event.seq,
    goal: previous?.goal ?? event.text,
    actor: isSubagent ? previous!.actor : event.actor,
    subtopic: isSubagent ? previous!.subtopic : event.subtopic ?? previous?.subtopic,
    subagent_states: isSubagent
      ? { ...previous?.subagent_states, [event.subagent!]: subagentState(event) }
      : previous?.subagent_states,
    status: event.type === 'finish' ? event.result : event.type === 'ask' ? 'waiting' : 'running',
    next: isSubagent ? previous!.next : event.type === 'finish' ? null : event.next,
    started_at: previous?.started_at ?? event.received_at,
    updated_at: event.received_at,
    open_problems: open,
    pending_ask: event.type === 'ask' ? event : null,
    last_event: event,
  };
}
