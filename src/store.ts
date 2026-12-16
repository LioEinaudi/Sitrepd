import { DatabaseSync } from 'node:sqlite';
import {
  advance, AppError, parseEvent, subagentState, type Receipt, type ReportEvent, type StoredEvent, type TaskState,
} from './protocol.js';

// last_stage is a private cursor. Branch events may report different stages
// and should never split a run of equal stages on the execution canvas.
type Counts = { last_stage: string | null; stage_count: number; problem_counts: { open: number; closed: number } };
type Snapshot = TaskState & Counts;

function tally(previous: Counts | undefined, event: ReportEvent): Counts {
  const branch = ('parent_id' in event && event.parent_id) || 'ref' in event || ('subagent' in event && event.subagent);
  const stage = branch ? previous?.last_stage ?? null : event.subtopic ?? event.session ?? null;
  const { open, closed } = previous?.problem_counts ?? { open: 0, closed: 0 };
  const resolved = Number(event.type === 'resolve');
  return {
    last_stage: stage,
    stage_count: (previous?.stage_count ?? 0) + Number(stage !== previous?.last_stage),
    problem_counts: { open: open + Number(event.type === 'problem') - resolved, closed: closed + resolved },
  };
}

function publicState({ last_stage, ...state }: Snapshot) {
  return state;
}

// Only the HTTP service opens this database. Events and the current snapshot
// share a transaction, so reads don't need to replay older events.
export class Store {
  private readonly db: DatabaseSync;
  private readonly legacySnapshots = new Map<string, Snapshot>();

  constructor(dbPath: string, { exclusive = false } = {}) {
    this.db = new DatabaseSync(dbPath);
    try {
      // The HTTP service owns this file for its lifetime, including in WAL
      // mode. Acquire before migrations. The OS releases the lock on a crash.
      if (exclusive) this.db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;');
      this.db.exec('PRAGMA busy_timeout = 1000; PRAGMA foreign_keys = ON;');
      this.transaction(true, () => {
        const version = this.db.prepare('PRAGMA user_version').get()!.user_version;
        if (version === 1) return;
        if (version !== 0) throw new Error('不支持此数据库版本，请检查应用版本和备份');
        this.db.exec(`
          CREATE TABLE tasks (
            task_id TEXT PRIMARY KEY,
            updated_at TEXT NOT NULL,
            snapshot TEXT NOT NULL
          ) STRICT;
          CREATE TABLE events (
            task_id TEXT NOT NULL REFERENCES tasks(task_id) DEFERRABLE INITIALLY DEFERRED,
            seq INTEGER NOT NULL CHECK(seq > 0),
            event_id TEXT NOT NULL,
            received_at TEXT NOT NULL,
            payload TEXT NOT NULL,
            PRIMARY KEY (task_id, seq),
            UNIQUE (task_id, event_id)
          ) STRICT, WITHOUT ROWID;
          PRAGMA user_version = 1;
        `);
      });
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private transaction<T>(write: boolean, run: () => T): T {
    try {
      this.db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
      const result = run();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      if (error instanceof Error && 'errcode' in error && typeof error.errcode === 'number' &&
          [5, 6].includes(error.errcode & 0xff)) {
        throw new AppError(503, 'STORE_BUSY', '数据库繁忙，请稍后重试');
      }
      throw error;
    }
  }

  private decode(value: string): Snapshot {
    const state = JSON.parse(value) as Snapshot;
    // New snapshots store null for a main thread without a phase. Missing
    // means an old writer that didn't separate branch and main progress.
    const legacy = !('subtopic' in state);
    if (state.subtopic === null) delete state.subtopic;
    if (!legacy && state.stage_count !== undefined && state.problem_counts && state.last_stage !== undefined) return state;

    // Recover once per version without rewriting any historical data on read.
    const cached = this.legacySnapshots.get(state.task_id);
    if (cached?.version === state.version) return structuredClone(cached);
    let counts: Counts | undefined;
    const branches = new Map<string, ReturnType<typeof subagentState>>();
    const history = this.db.prepare('SELECT payload, seq, received_at FROM events WHERE task_id = ? AND seq <= ? ORDER BY seq');
    for (const row of history.iterate(state.task_id, state.version)) {
      const event: ReportEvent = JSON.parse(String(row.payload));
      counts = tally(counts, event);
      if (!legacy) continue;
      if ('subagent' in event && event.subagent) {
        // A historical finish could carry subagent, but has no branch next.
        if (event.next) branches.set(event.subagent, subagentState({
          ...event, seq: Number(row.seq), received_at: String(row.received_at),
        }));
      } else {
        const phase = event.subtopic ?? event.session;
        if (phase) state.subtopic = phase;
        if (state.status === 'running' && event.type !== 'finish') {
          state.actor = event.actor;
          state.next = event.next;
        }
      }
    }
    if (branches.size) state.subagent_states = Object.fromEntries(branches);
    // A surviving snapshot still has a last event and its full list of
    // open problems even if an old export did not include every payload.
    counts ??= tally(undefined, state.last_event);
    counts.problem_counts.open = state.open_problems.length;
    const restored = { ...state, ...counts };
    this.legacySnapshots.set(state.task_id, structuredClone(restored));
    return restored;
  }

  private snapshot(taskId: string): Snapshot | undefined {
    const row = this.db.prepare('SELECT snapshot FROM tasks WHERE task_id = ?').get(taskId);
    return row ? this.decode(String(row.snapshot)) : undefined;
  }

  report(input: unknown): Receipt {
    // Parsing puts the whitelisted fields in schema order, independent of wire key order.
    const event = parseEvent(input);
    const payload = JSON.stringify(event);
    const { task_id, event_id } = event;
    return this.transaction(true, () => {
      const previous = this.snapshot(task_id);
      const version = previous?.version ?? 0;
      const existing = this.db.prepare(
        'SELECT seq, payload FROM events WHERE task_id = ? AND event_id = ?',
      ).get(task_id, event_id);
      if (existing) {
        if (existing.payload !== payload) {
          throw new AppError(409, 'EVENT_ID_CONFLICT', '相同事件 ID 已用于不同内容', version);
        }
        return { task_id, event_id, seq: Number(existing.seq), version, duplicate: true };
      }
      if (event.base_version !== version) {
        throw new AppError(409, 'VERSION_CONFLICT', '请用 get_task 同步版本后再提交', version);
      }
      if (event.type === 'start' && event.parent_task !== undefined) {
        const parent = this.db.prepare(
          "SELECT json_extract(snapshot, '$.project') AS project FROM tasks WHERE task_id = ?",
        ).get(event.parent_task);
        if (!parent || (event.project && parent.project && event.project !== parent.project)) {
          throw new AppError(409, 'INVALID_PARENT_TASK', 'parent_task 必须指向已有任务，双方指定项目时须属于同一项目');
        }
      }
      if (event.type !== 'start' && event.parent_id !== undefined) {
        const parent = this.db.prepare(
          'SELECT 1 FROM events WHERE task_id = ? AND event_id = ?',
        ).get(task_id, event.parent_id);
        if (!parent) throw new AppError(409, 'INVALID_PARENT_ID', 'parent_id 必须指向本任务已存在的事件');
      }

      const seq = version + 1;
      const received_at = new Date().toISOString();
      const state = { ...advance(previous, { ...event, seq, received_at }), ...tally(previous, event) };
      this.db.prepare(`
        INSERT INTO events(task_id, seq, event_id, received_at, payload) VALUES(?, ?, ?, ?, ?)
      `).run(task_id, seq, event_id, received_at, payload);
      this.db.prepare(`
        INSERT INTO tasks(task_id, updated_at, snapshot) VALUES(?, ?, ?)
        ON CONFLICT(task_id) DO UPDATE SET
          updated_at = excluded.updated_at, snapshot = excluded.snapshot
      `).run(task_id, received_at, JSON.stringify({ ...state, subtopic: state.subtopic ?? null }));
      this.legacySnapshots.delete(task_id);
      return { task_id, event_id, seq, version: seq, duplicate: false };
    });
  }

  get(taskId: string, afterSeq = 0): TaskState & { events: StoredEvent[] } {
    return this.transaction(false, () => {
      const state = this.snapshot(taskId);
      if (!state) throw new AppError(404, 'TASK_NOT_FOUND', '未找到此任务');
      const rows = this.db.prepare(`
        SELECT payload, seq, received_at FROM events WHERE task_id = ? AND seq > ? ORDER BY seq
      `).all(taskId, afterSeq);
      const events = rows.map((row) => ({
        ...JSON.parse(String(row.payload)), seq: row.seq, received_at: row.received_at,
      }));
      return { ...publicState(state), events };
    });
  }

  list() {
    return this.db.prepare('SELECT snapshot FROM tasks ORDER BY updated_at DESC, task_id')
      .all().map((row) => publicState(this.decode(String(row.snapshot))));
  }

  close(): void {
    this.db.close();
  }
}
