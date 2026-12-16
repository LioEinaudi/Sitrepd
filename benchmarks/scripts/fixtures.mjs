import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Store } from '../../dist/src/store.js';
import { advance, parseEvent } from '../../dist/src/protocol.js';

export const seed = 4317;
export const sizes = [100, 1000, 10000, 100000];
export const clients = [1, 4, 8, 16, 32];

export function event(task_id, base_version, event_id, actor = 'lead', long = false) {
  return {
    v: 1, task_id, event_id, actor, base_version,
    type: base_version ? 'progress' : 'start', text: 'Check 文档 ' + event_id,
    next: 'Verify', subtopic: 'Review',
    ...(long ? { detail: '测试😀Data'.repeat(400) } : {}),
  };
}

// Deliberately omit derived fields as a pre-project-map v1 writer did.
// The offline generator is outside all timed sections. Timed writes always
// use the live API and one durable transaction per event.
export function legacy(path, counts) {
  new Store(path).close();
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
  const insert = db.prepare('INSERT INTO events VALUES(?, ?, ?, ?, ?)');
  const save = db.prepare('INSERT INTO tasks VALUES(?, ?, ?)');
  for (const count of counts) {
    let state;
    const id = 'history-' + count;
    for (let i = 0; i < count; i++) {
      const raw = parseEvent(event(id, i, 'e' + (seed + i)));
      const time = new Date(1700000000000 + i).toISOString();
      insert.run(id, i + 1, raw.event_id, time, JSON.stringify(raw));
      state = advance(state, { ...raw, seq: i + 1, received_at: time });
    }
    delete state.subtopic;
    save.run(id, state.updated_at, JSON.stringify(state));
  }
  db.exec('COMMIT');
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  db.close();
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}
