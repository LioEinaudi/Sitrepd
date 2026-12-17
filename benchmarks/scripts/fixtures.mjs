import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const seed = 4317;
export const sizes = [100, 1000, 10000, 100000];
export const clients = [1, 4, 8, 16, 32];

export function event(task_id, base_version, event_id, actor = 'lead', long = false) {
  // The v1 writer stores these fields in schema order. Retries compare the
  // compact JSON byte for byte, including the position of any optional fields.
  return {
    v: 1, task_id, event_id, actor, subtopic: 'Review', base_version,
    text: 'Check 文档 ' + event_id,
    ...(long ? { detail: '测试😀Data'.repeat(400) } : {}),
    next: 'Verify', type: base_version ? 'progress' : 'start',
  };
}

// Deliberately omit derived fields as a pre-project-map v1 writer did.
// The offline generator is outside all timed sections. Timed writes always
// use the live API and one durable transaction per event.
export function legacy(path, counts) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      BEGIN IMMEDIATE;
      CREATE TABLE tasks (
        task_id TEXT PRIMARY KEY, updated_at TEXT NOT NULL, snapshot TEXT NOT NULL
      ) STRICT;
      CREATE TABLE events (
        task_id TEXT NOT NULL REFERENCES tasks(task_id) DEFERRABLE INITIALLY DEFERRED,
        seq INTEGER NOT NULL CHECK(seq > 0),
        event_id TEXT NOT NULL, received_at TEXT NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY (task_id, seq), UNIQUE (task_id, event_id)
      ) STRICT, WITHOUT ROWID;
      PRAGMA user_version = 1;
    `);
    const insert = db.prepare('INSERT INTO events VALUES(?, ?, ?, ?, ?)');
    const save = db.prepare('INSERT INTO tasks VALUES(?, ?, ?)');
    const timestamp = i => new Date(1700000000000 + i).toISOString();
    for (const count of counts) {
      const id = 'history-' + count;
      const report = i => event(id, i, 'e' + (seed + i));
      for (let i = 0; i < count; i++) {
        const raw = report(i);
        insert.run(id, i + 1, raw.event_id, timestamp(i), JSON.stringify(raw));
      }
      // This fixture contains one start and only trunk progress events.
      const last = report(count - 1);
      const updated_at = timestamp(count - 1);
      save.run(id, updated_at, JSON.stringify({
        task_id: id, version: count, goal: report(0).text, actor: last.actor,
        status: 'running', next: last.next, started_at: timestamp(0), updated_at,
        open_problems: [], pending_ask: null,
        last_event: { ...last, seq: count, received_at: updated_at },
      }));
    }
    db.exec('COMMIT');
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    db.close();
  }
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}
