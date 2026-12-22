import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createTimeline, initialState, pause, play, projectAt, seek, step, summaryAt, transitionAt } from '../web/timeline.js';
import { buildTree } from '../web/tree.js';
import type { ReportEvent, StoredEvent } from '../web/types.js';
import { interleaved } from './interleaved.js';
import { noiseEvents } from './noise.js';

function fixture(path: string): ReportEvent[] {
  return readFileSync(path, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
}

function stored(events: ReportEvent[]): StoredEvent[] {
  return events.map((event, i) => ({ ...event, seq: i + 1, received_at: new Date(i * 1000).toISOString() }));
}

const legacy = fixture('tests/fixtures/legacy.ndjson');

test('legacy branch-labelled controls change task status without moving the main phase', () => {
  const events = stored(legacy).map(e => e.seq < 6 ? e : {
    ...e, subagent: e.seq === 8 ? 'finish-only' : 'historical', subtopic: 'branch', actor: 'worker',
  });
  const timeline = createTimeline(events);
  for (const [seq, status] of [[6, 'waiting'], [7, 'running'], [8, 'done']] as const) {
    const state = projectAt(timeline, seq);
    const event = events[seq - 1];
    assert.equal(state.status, status);
    assert.equal(state.actor, 'worker');
    assert.equal(state.next, 'next' in event ? event.next : null);
    assert.equal(state.pending_ask, seq === 6 ? event : null);
    assert.equal(state.stage_count, 1);
    assert.equal(state.subtopic, undefined);
    assert.equal(state.subagent_states?.historical.seq, Math.min(seq, 7));
    assert.equal(state.subagent_states?.['finish-only'], undefined);
  }
});

test('every inclusive prefix matches the visible reports in both directions', () => {
  for (const reports of [fixture('demo/fusion.ndjson'), fixture('demo/method.ndjson'), legacy,
    noiseEvents('noise'), interleaved]) {
    const events = stored(reports);
    const first = events[0];
    assert.ok(first.type === 'start');
    const timeline = createTimeline(events, 'server');
    for (const { seq } of [...events, ...events.toReversed()]) {
      const prefix = events.slice(0, seq);
      const main = prefix.filter(e => !('subagent' in e && e.subagent));
      const control = main.at(-1)!;
      const phase = main.findLast(e => e.subtopic ?? e.session);
      const fixes = prefix.filter(e => e.type === 'resolve');
      const problems = prefix.filter(e => e.type === 'problem' && !fixes.some(f => f.ref === e.event_id));
      const snapshot = projectAt(timeline, seq);
      assert.deepEqual(snapshot.events, prefix);
      assert.equal(snapshot.instance, 'server');
      assert.equal(snapshot.version, seq);
      assert.equal(snapshot.task_id, first.task_id);
      assert.equal(snapshot.goal, first.text);
      assert.equal(snapshot.started_at, first.received_at);
      assert.equal(snapshot.project, first.project);
      assert.equal(snapshot.last_event, events[seq - 1]);
      assert.equal(snapshot.updated_at, events[seq - 1].received_at);
      assert.equal(snapshot.status, control.type === 'finish' ? control.result : control.type === 'ask' ? 'waiting' : 'running');
      assert.equal(snapshot.pending_ask, control.type === 'ask' ? control : null);
      assert.equal(snapshot.actor, control.actor);
      assert.equal(snapshot.next, 'next' in control ? control.next : null);
      assert.equal(snapshot.subtopic, phase?.subtopic ?? phase?.session);
      assert.equal(snapshot.stage_count, buildTree(prefix).segments.length);
      assert.deepEqual(snapshot.open_problems, problems);
      assert.deepEqual(snapshot.problem_counts, { open: problems.length, closed: fixes.length });
      assert.equal(timeline.meta[seq - 1].decisions, prefix.filter(e => e.type === 'decision').length);
      assert.equal(timeline.meta[seq - 1].questions, prefix.filter(e => e.type === 'ask').length);
      const branches = prefix.flatMap(e => 'subagent' in e && e.subagent ? [[e.subagent, e] as const] : []);
      assert.deepEqual(Object.entries(snapshot.subagent_states ?? {}).map(([k, v]) => [k, v.seq]),
        [...new Map(branches)].map(([k, v]) => [k, v.seq]));
    }
  }
});

test('branch problems and fixes advance the shared history without answering the main question', () => {
  const fields = (id: string) => ({
    v: 1 as const, task_id: 'child', event_id: id, actor: 'lead', text: id, base_version: Number(id) - 1,
  });
  const worker = { subagent: '__proto__', actor: 'tester', next: 'test', subtopic: 'branch' };
  const events = stored([
    { ...fields('1'), type: 'start', next: 'ask', project: 'site', parent_task: 'parent', session: 'A' },
    { ...fields('2'), type: 'ask', next: 'wait', subtopic: 'B', session: 'old' },
    { ...fields('3'), ...worker, type: 'problem', parent_id: '1' },
    { ...fields('4'), ...worker, type: 'progress', parent_id: '3', outcome: 'dropped' },
    { ...fields('5'), ...worker, type: 'resolve', ref: '3', parent_id: '1', evidence: 'passed' },
    { ...fields('6'), type: 'answer', ref: '2', parent_id: '1', session: 'A', actor: 'other', next: 'ship' },
    { ...fields('7'), type: 'progress', next: 'finish', subtopic: 'A' },
    { ...fields('8'), type: 'progress', next: 'publish' },
  ]);
  const timeline = createTimeline(events);
  events.pop();
  assert.equal(timeline.events.length, 8);
  assert.equal(summaryAt(timeline, 1).subtopic, 'A');
  for (const seq of [2, 3, 4, 5, 3]) {
    const snapshot = projectAt(timeline, seq);
    assert.equal(snapshot.parent_task, 'parent');
    assert.equal(snapshot.status, 'waiting');
    assert.equal(snapshot.actor, 'lead');
    assert.equal(snapshot.next, 'wait');
    assert.equal(snapshot.pending_ask, events[1]);
    assert.equal(snapshot.subtopic, 'B');
    assert.equal(snapshot.stage_count, 2);
    assert.equal(snapshot.updated_at, events[seq - 1].received_at);
    assert.deepEqual(snapshot.open_problems, seq === 3 || seq === 4 ? [events[2]] : []);
    if (seq === 2) assert.ok(!('subagent_states' in snapshot));
    else assert.deepEqual(snapshot.subagent_states, {
      ['__proto__']: {
        seq, event_id: String(seq), actor: 'tester', text: String(seq), next: 'test',
        updated_at: events[seq - 1].received_at, ...(seq === 3 ? {} : { outcome: seq === 4 ? 'dropped' : 'adopted' }),
      },
    });
  }
  const answer = summaryAt(timeline, 6);
  assert.equal(answer.status, 'running');
  assert.equal(answer.pending_ask, null);
  assert.equal(answer.actor, 'other');
  assert.equal(answer.next, 'ship');
  assert.equal(answer.subtopic, 'A');
  assert.equal(answer.stage_count, 2);
  assert.equal(summaryAt(timeline, 7).stage_count, 3);
  assert.equal(summaryAt(timeline, 8).stage_count, 4);
  assert.equal(summaryAt(timeline, 8).subtopic, 'A');
});

test('failure and cancellation end waiting and preserve unresolved problems', () => {
  for (const result of ['failed', 'cancelled'] as const) {
    const events = stored([legacy[0], { ...legacy[2], base_version: 1 }, { ...legacy[5], base_version: 2 }, {
      v: 1, task_id: legacy[0].task_id, actor: 'lead', event_id: 'end', type: 'finish',
      text: 'stopped', base_version: 3, result,
    }]);
    const timeline = createTimeline(events);
    const end = projectAt(timeline, 4);
    assert.equal(end.status, result);
    assert.equal(end.pending_ask, null);
    assert.equal(end.next, null);
    assert.deepEqual(end.open_problems, [events[1]]);
    assert.equal(projectAt(timeline, 3).pending_ask, events[2]);
  }
});

test('receipt gaps retain sequence order, compress only above 10 seconds and scale after compression', () => {
  for (const raw of [-1, 0, 250, 10_000, 10_001, 840_000, 5_000_000_000, NaN]) {
    const events = stored(legacy.slice(0, 2));
    events[1].received_at = Number.isNaN(raw) ? 'bad' : new Date(raw).toISOString();
    const timeline = createTimeline(events);
    const gap = Number.isNaN(raw) ? 900 : Math.max(0, raw);
    for (const speed of [0.5, 1, 2, 4] as const) {
      for (const skipIdle of [false, true]) {
        assert.deepEqual(transitionAt(timeline, 1, { speed, skipIdle, pacing: 'event' }),
          { delayMs: 900 / speed, skippedIdleMs: 0 });
        assert.deepEqual(transitionAt(timeline, 1, { speed, skipIdle, pacing: 'realtime' }),
          skipIdle && gap > 10_000 ? { delayMs: 700 / speed, skippedIdleMs: gap } : { delayMs: gap / speed, skippedIdleMs: 0 });
      }
    }
  }
});

test('seeking and stepping pause, play rewinds only at the end, and short tasks stay stopped', () => {
  const state = initialState(7);
  assert.deepEqual(state, { cursor: 1, horizon: 7, playing: false, speed: 1, pacing: 'event', skipIdle: true });
  const fromNode = play(initialState(7, 3));
  assert.deepEqual(pause(fromNode), initialState(7, 3));
  assert.deepEqual(step(fromNode, 1), initialState(7, 4));
  assert.deepEqual(step(play(state), -1), state);
  assert.deepEqual(seek(fromNode, -2), state);
  const end = seek(fromNode, 9);
  assert.deepEqual(end, initialState(7, 7));
  assert.deepEqual(step(end, 1), end);
  assert.deepEqual(play(end), play(state));
  assert.deepEqual(play(initialState(1)), initialState(1));
  assert.deepEqual(play(initialState(0)), initialState(0));
  assert.throws(() => projectAt(createTimeline([]), 1), RangeError);
});
