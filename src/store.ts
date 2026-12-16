import { DatabaseSync } from 'node:sqlite';
import { advance, AppError, parseEvent, type Receipt, type StoredEvent, type TaskState } from './protocol.js';

// Only the HTTP service opens this database. Events and the current snapshot
// share a transaction, so reads don't need to replay older events.
export class Store {
  private readonly db: DatabaseSync;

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

  private snapshot(taskId: string): TaskState | undefined {
    const row = this.db.prepare('SELECT snapshot FROM tasks WHERE task_id = ?').get(taskId);
    return row ? JSON.parse(String(row.snapshot)) : undefined;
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
      if (event.type !== 'start' && event.parent_id !== undefined) {
        const parent = this.db.prepare(
          'SELECT 1 FROM events WHERE task_id = ? AND event_id = ?',
        ).get(task_id, event.parent_id);
        if (!parent) throw new AppError(409, 'INVALID_PARENT_ID', 'parent_id 必须指向本任务已存在的事件');
      }

      const seq = version + 1;
      const received_at = new Date().toISOString();
      const state = advance(previous, { ...event, seq, received_at });
      this.db.prepare(`
        INSERT INTO events(task_id, seq, event_id, received_at, payload) VALUES(?, ?, ?, ?, ?)
      `).run(task_id, seq, event_id, received_at, payload);
      this.db.prepare(`
        INSERT INTO tasks(task_id, updated_at, snapshot) VALUES(?, ?, ?)
        ON CONFLICT(task_id) DO UPDATE SET
          updated_at = excluded.updated_at, snapshot = excluded.snapshot
      `).run(task_id, received_at, JSON.stringify(state));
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
      return { ...state, events };
    });
  }

  list(): TaskState[] {
    return this.db.prepare('SELECT snapshot FROM tasks ORDER BY updated_at DESC, task_id')
      .all().map((row) => JSON.parse(String(row.snapshot)));
  }

  close(): void {
    this.db.close();
  }
}
