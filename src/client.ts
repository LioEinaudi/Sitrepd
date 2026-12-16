import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { readToken } from './config.js';
import {
  AppError, idSchema, projectSchema, subagentStateSchema, versionSchema, type ReportEvent, type StoredEvent, type TaskState,
} from './protocol.js';

export type Endpoint = { port: number; dataDir: string };
export type Task = TaskState & { events: StoredEvent[] };

const receipt = z.object({
  task_id: z.string(), event_id: z.string(), seq: z.number().int().positive(),
  version: z.number().int().positive(), duplicate: z.boolean(),
});
const rejection = z.object({
  error: z.object({ code: z.string(), message: z.string(), version: z.number().int().nonnegative().optional() }),
});
const common = z.object({
  task_id: z.string(), version: z.number().int().positive(), actor: z.string(), goal: z.string(),
  updated_at: z.string(), started_at: z.string(),
  status: z.enum(['running', 'waiting', 'done', 'failed', 'cancelled']),
  project: projectSchema.optional(), parent_task: idSchema.optional(), stage_count: versionSchema.optional(),
});
// Older daemons omit the project map fields.
const index = z.object({ tasks: z.array(common.extend({
  next: z.string().nullable().optional(), evidence: z.string().optional(),
  open_problems: versionSchema.optional(), closed_problems: versionSchema.optional(),
})) });
const branches = z.record(subagentStateSchema);
const task = common.extend({
  problem_counts: z.object({ open: versionSchema, closed: versionSchema }).optional(),
  subtopic: z.string().optional(),
  // Validate without replacing the record. Zod 3 drops the valid branch name "__proto__".
  subagent_states: z.unknown().refine(value => branches.safeParse(value).success).optional(),
  events: z.array(z.unknown()), last_event: z.object({}).passthrough(),
  next: z.string().nullable(), open_problems: z.array(z.unknown()), pending_ask: z.object({}).passthrough().nullable(),
});

export class SitrepClient {
  readonly url: string;

  constructor(readonly endpoint: Endpoint, private readonly autoStart = false) {
    this.url = 'http://127.0.0.1:' + endpoint.port + '/';
  }

  dashboard(taskId: string) {
    return this.url + '?task=' + encodeURIComponent(taskId);
  }

  async list() {
    return this.request('api/tasks', data => index.parse(data).tasks);
  }

  async get(taskId: string, afterSeq?: number): Promise<Task> {
    const query = afterSeq === undefined ? '' : '?after_seq=' + afterSeq;
    return this.request('api/tasks/' + encodeURIComponent(taskId) + query, data => {
      const state = task.parse(data);
      if (state.task_id === taskId) return state as Task;
    });
  }

  async report(event: ReportEvent) {
    return this.request('api/events', data => {
      const ack = receipt.parse(data);
      if (ack.task_id === event.task_id && ack.event_id === event.event_id &&
          ack.seq === event.base_version + 1 && (ack.duplicate ? ack.version >= ack.seq : ack.version === ack.seq)) {
        return ack;
      }
    }, event);
  }

  private async request<T>(path: string, validate: (data: unknown) => T | undefined, event?: ReportEvent): Promise<T> {
    // Recover from lost responses by resending exactly the same bytes. A 4xx
    // is definitive and must reach the caller before considering a new version.
    const body = event && JSON.stringify(event);
    let canBootstrap = this.autoStart && !!event;
    const delays = [0, 150, 450];
    for (const [attempt, wait] of delays.entries()) {
      if (wait) await delay(wait);
      try {
        const response = await fetch(this.url + path, {
          signal: AbortSignal.timeout(2000), redirect: 'error',
          ...(event && {
            method: 'POST',
            headers: { authorization: 'Bearer ' + readToken(this.endpoint.dataDir), 'content-type': 'application/json' },
            body,
          }),
        });
        const data: unknown = await response.json();
        if (response.status >= 400 && response.status < 500) {
          const { error } = rejection.parse(data);
          throw new AppError(response.status, error.code, error.message, error.version);
        }
        if (!response.ok) continue;
        const result = validate(data);
        if (result !== undefined) return result;
      } catch (error) {
        if (error instanceof AppError) throw error;
        const err = error as NodeJS.ErrnoException;
        // A brand-new data directory has no token yet. In both cases the
        // daemon helper probes health and only starts on ECONNREFUSED.
        if (canBootstrap && attempt < delays.length - 1 &&
            (err.code === 'ENOENT' || (err.cause as NodeJS.ErrnoException)?.code === 'ECONNREFUSED')) {
          canBootstrap = false;
          const { ensureDaemon } = await import('./daemon.js');
          try {
            await ensureDaemon(this.endpoint);
          } catch {
            break;
          }
        }
      }
    }
    if (event) throw new AppError(503, 'DELIVERY_UNCONFIRMED', '未送达或未能确认回执。请检查服务与数据目录，恢复后用原 ID 和内容重试。');
    throw new AppError(503, 'READ_FAILED', '读取失败，请检查本地汇报服务。');
  }
}
