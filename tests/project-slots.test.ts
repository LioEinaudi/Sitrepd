import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { TaskSummary } from '../web/types.js';
import { composeProject, defaultExpandedTaskId, headerBox, layoutProject } from '../web/project.js';
import { parseCanvasSettings, parseExpandedProjects, projectFingerprint, slotFingerprint } from '../web/preferences.js';

function summary(task_id: string, start: number, status: TaskSummary['status'] = 'done', parent_task?: string): TaskSummary {
  return {
    task_id, project: 'Docs', parent_task, goal: task_id, actor: 'test', status, version: 2,
    started_at: new Date(start).toISOString(), updated_at: new Date(start + 1000).toISOString(),
    stage_count: 1, open_problems: 0, closed_problems: 0, next: null,
  };
}

test('project entry prefers the most recently updated active task with deterministic ties', () => {
  const running = summary('a', 1, 'running'), waiting = summary('b', 2, 'waiting');
  const failed = summary('c', 3, 'failed');
  assert.equal(defaultExpandedTaskId([]), undefined);
  assert.equal(defaultExpandedTaskId([failed, summary('d', 2)]), 'c');
  assert.equal(defaultExpandedTaskId([running, failed, waiting]), 'b');
  running.updated_at = waiting.updated_at;
  assert.equal(defaultExpandedTaskId([waiting, running]), 'b');
  running.started_at = waiting.started_at;
  assert.equal(defaultExpandedTaskId([waiting, running]), 'a');
  running.updated_at = failed.updated_at;
  assert.equal(defaultExpandedTaskId([waiting, running, failed]), 'a');
});

const empty = { x: 0, y: 0, width: 0, height: 0 };
const wide = { x: -13, y: 85, width: 2300, height: 280 };

test('project lanes preserve the skeleton and normalize the inner origin at both layout sizes', () => {
  for (const narrow of [true, false]) {
    const skeleton = layoutProject([summary('a', 1), summary('b', 2)], narrow);
    const original = structuredClone(skeleton);
    assert.deepEqual(composeProject(skeleton, new Map(), narrow).bounds, skeleton.bounds);
    const { slots, bounds } = composeProject(skeleton, new Map([['b', wide], ['a', empty]]), narrow);
    assert.deepEqual(skeleton, original);
    assert.deepEqual([...slots.keys()], ['a', 'b']);
    const a = slots.get('a')!, b = slots.get('b')!;
    const card = skeleton.tiles.get('a')!;
    assert.equal(a.x, card.x);
    assert.equal(a.width, card.width);
    assert.equal(a.height, narrow ? 188 : 246);
    assert.equal(a.y, skeleton.bounds.height + (narrow ? 56 : 84));
    assert.equal(a.path, `M ${card.width / 2} ${card.height} L ${card.width / 2} ${a.y}`);
    assert.equal(b.y, a.y + a.height + (narrow ? 36 : 52));
    assert.equal(b.x, skeleton.tiles.get('b')!.x);
    assert.equal(b.width, wide.width + (narrow ? 28 : 48));
    assert.equal(b.height, wide.height + (narrow ? 74 : 94));
    assert.equal(b.origin.x + wide.x, b.x + (narrow ? 14 : 24));
    assert.equal(b.origin.y + wide.y, b.y + (narrow ? 60 : 74));
    assert.deepEqual(bounds, { x: 0, y: 0, width: b.x + b.width, height: b.y + b.height });
  }
});

test('a lower card diverts its sibling stem through the column gutter', () => {
  const skeleton = layoutProject([summary('a', 1), summary('b', 2, 'done', 'a'), summary('c', 3, 'done', 'a')]);
  const { slots, bounds } = composeProject(skeleton, new Map([['b', empty]]));
  const slot = slots.get('b')!;
  assert.ok(slot.path.startsWith('M 554 216 L 554 228 Q 554 240 '));
  assert.match(slot.path, /Q 751 240 751 252/);
  assert.ok(slot.path.endsWith('L 554 ' + slot.y));
  assert.equal(bounds.width, 751);
});

test('wide and stacked lanes route separate tracks around every intervening card and lane', () => {
  const tasks = [summary('root', 1), ...Array.from({ length: 6 }, (_, i) => summary(String(i), i + 2, 'done', 'root'))];
  for (const narrow of [false, true]) {
    const skeleton = layoutProject(tasks, narrow);
    const { slots, bounds } = composeProject(skeleton, new Map(tasks.toReversed().map(t => [t.task_id, wide])), narrow);
    assert.equal(bounds.x, -22 - 5 * 14);
    assert.equal(bounds.x + bounds.width, slots.get('0')!.x + slots.get('0')!.width);
    assert.deepEqual([...slots.keys()], tasks.map(t => t.task_id));
    for (let i = 0; i < 6; i++) {
      const slot = slots.get(String(i))!;
      assert.ok(slot.path.includes(`Q ${-22 - i * 14} `));
      // Each rounded bend lies within the rectangle of its control polygon.
      const points = slot.path.replace(/[MLQ] /g, '').split(' ').map(Number);
      for (let j = 2; j < points.length; j += 2) {
        const x = [points[j - 2], points[j]], y = [points[j - 1], points[j + 1]];
        assert.ok(Math.min(...x) >= bounds.x && Math.max(...x) <= bounds.x + bounds.width);
        for (const box of [...skeleton.tiles.values(), ...slots.values()]) {
          assert.ok(Math.max(...x) <= box.x || Math.min(...x) >= box.x + box.width ||
            Math.max(...y) <= box.y || Math.min(...y) >= box.y + box.height, slot.path);
        }
      }
    }
  }
});

test('a detour blocked by a shorter earlier lane continues around that lane', () => {
  const skeleton = layoutProject([summary('a', 1), summary('b', 2), summary('c', 3)]);
  const { slots } = composeProject(skeleton, new Map([['a', { ...wide, width: 350 }], ['b', wide], ['c', empty]]));
  assert.match(slots.get('c')!.path, /Q -22 /);
});

test('screen headers stay inside the safe viewport, avoid overlap and hide offscreen', () => {
  const safe = { left: 16, top: 82, right: 304, bottom: 480 };
  const slot = { x: 0, y: 100, width: 2000, height: 300 };
  const bar = (x: number, y: number, zoom = 1, previousBottom?: number) =>
    headerBox(slot, { x, y, zoom }, safe, 36, previousBottom);
  assert.deepEqual(bar(-1350, -100), { x: 16, y: 86, width: 288, height: 36 });
  assert.deepEqual(bar(240, 0), { x: 124, y: 108, width: 180, height: 36 });
  assert.deepEqual(bar(80, 0), { x: 80, y: 108, width: 224, height: 36 });
  assert.deepEqual(bar(-1770, 0), { x: 16, y: 108, width: 214, height: 36 });
  assert.equal(headerBox(slot, { x: 0, y: 0, zoom: 1 }, { ...safe, right: 170 }, 36)?.width, 154);
  assert.deepEqual(bar(20, 100, .08), { x: 16, y: 90, width: 180, height: 36 });
  assert.equal(bar(0, 0, 1, 120)?.y, 124);
  assert.equal(bar(0, 350)?.y, 444);
  assert.equal(bar(0, -290), undefined);
  assert.equal(bar(0, 360), undefined);
  assert.equal(bar(-1940, 0), undefined);
  assert.equal(bar(260, 0), undefined);
});

test('remembered expansion validates opaque hashes, incarnations, explicit empty sets and storage limits', () => {
  const hash = (s: string) => createHash('sha256').update(s).digest('base64url');
  const project = '项目 🗂', id = 'cache:live', start = new Date(0).toISOString();
  const key = projectFingerprint(project), fp = slotFingerprint(project, id, start);
  assert.equal(key, 'p:' + hash(project));
  assert.equal(fp, 'e:' + hash([project, id, start].join('\0')));
  assert.notEqual(fp, slotFingerprint(project, id, new Date(1).toISOString()));
  const parse = (projects: object) => parseExpandedProjects(JSON.stringify({ v: 1, projects }));
  assert.deepEqual(parse({ [key]: [fp] }).get(key), [fp]);
  assert.deepEqual(parse({ [key]: [] }).get(key), []);
  assert.equal(parse({}).get(key), undefined);
  assert.equal(parse({ [project]: [fp] }).size, 0);
  assert.equal(parse({ [key]: [id] }).size, 0);
  assert.equal(parse({ [key]: [fp, fp] }).size, 0);
  const ids = Array.from({ length: 33 }, (_, i) => String(i));
  assert.equal(parse({ [key]: ids.map(id => slotFingerprint(project, id, start)) }).size, 0);
  assert.equal(parse(Object.fromEntries(ids.map(id => [projectFingerprint(id), []]))).size, 0);
});

test('canvas settings accept partial preferences and reject malformed or unsupported values', () => {
  const defaults = { v: 2, projectExpansion: 'latest', densityControl: 'global', entryCamera: 'latest',
    defaultHistoryView: 'compact', minimapMode: 'auto', showReminders: true };
  for (const raw of [null, '{', '{"v":2}', '{"v":1,"entryCamera":["fit"]}', '{"v":1,"projectExpansion":"all"}']) {
    assert.deepEqual(parseCanvasSettings(raw), defaults);
  }
  assert.deepEqual(parseCanvasSettings('{"v":1,"projectExpansion":"none"}'), { ...defaults, projectExpansion: 'none' });
  const settings = { v: 1, projectExpansion: 'remember', densityControl: 'per-task', entryCamera: 'fit' };
  assert.deepEqual(parseCanvasSettings(JSON.stringify(settings)), { ...defaults, ...settings, v: 2 });
});
