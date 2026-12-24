import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { ReportEvent, TaskSummary } from '../web/types.js';
import { composeProject, defaultExpandedTaskId, handoffAnchors, handoffPath, headerBox,
  interpolateProject, layoutProject, projectSafeRegions } from '../web/project.js';
import { layoutTree, type Box } from '../web/layout.js';
import { projectTree, type ProjectionOptions } from '../web/projection.js';
import { buildTree } from '../web/tree.js';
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

test('in-place expansion leaves the skeleton intact and normalizes positive and negative origins', () => {
  for (const narrow of [true, false]) {
    const skeleton = layoutProject([summary('a', 1), summary('b', 2)], narrow);
    const original = structuredClone(skeleton);
    assert.deepEqual(composeProject(skeleton, new Map(), narrow).bounds, skeleton.bounds);
    const inputs = new Map([['b', wide], ['a', empty]]);
    const layout = composeProject(skeleton, inputs, narrow);
    const { slots, bounds, latest, tiles, edges } = layout;
    assert.deepEqual(skeleton, original);
    assert.deepEqual([...slots.keys()], ['a', 'b']);
    assert.deepEqual(slots.get('a'), narrow
      ? { x: 0, y: 0, width: 268, height: 202, origin: { x: 20, y: 68 } }
      : { x: 0, y: 0, width: 384, height: 272, origin: { x: 32, y: 88 } });
    assert.deepEqual(slots.get('b'), narrow
      ? { x: 0, y: 238, width: 2340, height: 368, origin: { x: 33, y: 221 } }
      : { x: 0, y: 346, width: 2364, height: 400, origin: { x: 45, y: 349 } });
    assert.deepEqual(bounds, { x: 0, y: 0, width: narrow ? 2340 : 2364, height: narrow ? 606 : 746 });
    assert.equal(latest, tiles.get('b'));
    assert.equal(edges[0].to, latest);
    assert.deepEqual(composeProject(skeleton, new Map([...inputs].reverse()), narrow), layout);
  }
});

const parallel = [summary('root', 1), summary('left', 2, 'done', 'root'), summary('right', 3, 'done', 'root'),
  summary('next', 4, 'done', 'right')];

test('only taller siblings displace the next row, and collapse restores every card', () => {
  const skeleton = layoutProject(parallel);
  const inputs = new Map([['left', wide]]);
  const layout = composeProject(skeleton, inputs);
  const height = (id: string) => layout.tiles.get(id)!.height;
  const nextY = layout.tiles.get('next')!.y;
  assert.equal(nextY, skeleton.tiles.get('next')!.y + height('left') - height('right'));
  inputs.set('right', empty);
  assert.equal(composeProject(skeleton, inputs).tiles.get('next')!.y, nextY);
  inputs.set('right', { ...wide, height: wide.height + 121 });
  assert.equal(composeProject(skeleton, inputs).tiles.get('next')!.y, nextY + 121);
  inputs.clear();
  assert.deepEqual(composeProject(skeleton, inputs), { ...skeleton, slots: new Map() });
});

// Bézier curves stay within the bounds of their control points.
function avoids(path: string, obstacles: Box[]) {
  let x = 0, y = 0;
  for (const segment of path.split(/ (?=[MLQC] )/)) {
    const [type, ...values] = segment.split(' ');
    const xs = values.filter((_, i) => !(i % 2)).map(Number), ys = values.filter((_, i) => i % 2).map(Number);
    if (type !== 'M') {
      xs.unshift(x);
      ys.unshift(y);
    }
    assert.ok([...xs, ...ys].every(Number.isFinite), path);
    for (const box of obstacles) {
      assert.ok(Math.max(...xs) <= box.x || Math.min(...xs) >= box.x + box.width ||
        Math.max(...ys) <= box.y || Math.min(...ys) >= box.y + box.height, segment + ' crosses ' + JSON.stringify(box));
    }
    x = xs.at(-1)!;
    y = ys.at(-1)!;
  }
}

test('wide sibling expansion keeps the owner fixed and clears cards and corridors throughout interpolation', () => {
  for (const narrow of [false, true]) {
    const skeleton = layoutProject(parallel, narrow);
    const start = composeProject(skeleton, new Map(), narrow);
    const end = composeProject(skeleton, new Map([['left', wide], ['right', empty]]), narrow);
    const owner = skeleton.tiles.get('left')!;
    for (const u of [0, .1, .25, .5, .75, .9, 1]) {
      const pose = interpolateProject(start, end, u);
      const left = pose.tiles.get('left')!, right = pose.tiles.get('right')!;
      assert.deepEqual([left.x, left.y, right.y], [owner.x, owner.y, owner.y]);
      assert.equal(left.width, owner.width + (end.tiles.get('left')!.width - owner.width) * u);
      assert.equal(right.x - left.width, narrow ? 28 : 48);
      assert.ok(pose.tiles.get('next')!.y >= left.y + left.height + (narrow ? 36 : 74) - .001);
      for (const edge of pose.edges) {
        const phase = { shell: u, content: 0 };
        const reveal = new Map([['left', phase], ['right', phase]]);
        const { d } = handoffPath(edge, pose, new Map(), narrow, reveal);
        avoids(d, [...pose.tiles.values()].filter(tile => tile !== edge.from && tile !== edge.to));
      }
    }
    const halfway = interpolateProject(start, end, .5);
    const reversed = interpolateProject(halfway, start, .5);
    assert.equal(reversed.tiles.get('left')!.width, interpolateProject(start, end, .25).tiles.get('left')!.width);
    assert.deepEqual(interpolateProject(reversed, start, 1), start);
  }
});

test('a cross-row shortcut stays outside every intervening card and within the composed extent', () => {
  const skeleton = layoutProject(parallel);
  skeleton.edges.push({ ...skeleton.edges[0], to: skeleton.tiles.get('next')! });
  const layout = composeProject(skeleton, new Map([['left', wide], ['right', wide]]));
  const { d } = handoffPath(layout.edges.at(-1)!, layout, new Map());
  avoids(d, layout.rows[1]);
  assert.ok(layout.bounds.width > layout.tiles.get('right')!.x + layout.tiles.get('right')!.width);
  assert.ok(d.includes(' ' + layout.bounds.width + ' '));
});

const fields = (event_id: string) => ({
  v: 1 as const, task_id: 'a', event_id, actor: 'lead', text: event_id, next: 'test', base_version: 0,
});
const start = { ...fields('start'), type: 'start' as const };
const finish = { ...fields('finish'), type: 'finish' as const, result: 'done' as const };
const progress = (id: string) => ({ ...fields(id), type: 'progress' as const });

function execution(events: ReportEvent[],
    status: TaskSummary['status'], options: ProjectionOptions = {}, narrow = false) {
  const tree = buildTree(events.map((event, i) => ({
    ...event, base_version: i, seq: i + 1, received_at: new Date(i).toISOString(),
  })));
  const projection = projectTree(tree, options);
  const scene = layoutTree(projection, new Set(), narrow);
  return { scene, anchors: handoffAnchors(summary('a', 1, status), projection, scene) };
}

test('handoffs prefer visible terminals and never follow a late report on an earlier branch', () => {
  const events = [start, progress('dispatch'), progress('trunk'),
    { ...progress('branch'), parent_id: 'dispatch', outcome: 'adopted' as const },
    { ...progress('worker'), subagent: 'remote' }, finish];
  for (const status of ['done', 'failed', 'cancelled'] as const) {
    const { anchors } = execution(events, status);
    assert.equal(anchors.entry?.tile.id, 'start');
    assert.equal(anchors.exit?.tile.id, 'finish');
    const filtered = execution(events, status, { visibleNodeKinds: new Set(['progress', 'result']) });
    assert.equal(filtered.anchors.entry?.tile.id, 'dispatch');
    assert.equal(filtered.anchors.exit?.tile.id, 'trunk');
  }
  for (const status of ['running', 'waiting'] as const) {
    const { anchors } = execution(events.slice(0, -1), status);
    assert.equal(anchors.exit?.tile.id, 'trunk');
  }
});

test('filtered openings accept a promoted root, ignore dropped branches, and attach to projected capsules', () => {
  const reports = [start, progress('dispatch'), { ...progress('work'), parent_id: 'dispatch' }];
  const promoted = execution(reports, 'running', { visibleNodeKinds: new Set(['attempt']) });
  assert.equal(promoted.anchors.entry?.tile.id, 'work');
  assert.equal(promoted.anchors.exit?.tile.id, 'work');
  const dropped = execution([...reports, { ...progress('drop'), outcome: 'dropped', parent_id: 'dispatch' }],
    'done', { visibleNodeKinds: new Set(['result']) });
  assert.equal(dropped.anchors.entry, undefined);
  assert.equal(dropped.anchors.exit, undefined);
  const updates = Array.from({ length: 6 }, (_, i) => ({ ...progress('work' + i), detail: 'more' }));
  const { anchors, scene } = execution([start, ...updates], 'waiting', { visibleNodeKinds: new Set(['progress']) });
  assert.equal(scene.tiles.size, 1);
  assert.equal(anchors.entry?.tile.id, '@d:work0');
  assert.equal(anchors.exit?.tile, scene.tiles.get('@d:work0'));
});

test('loading, error and empty shells have finite anchors, including a clear entry gutter', () => {
  for (const narrow of [false, true]) {
    const base = layoutProject([summary('a', 1), summary('b', 2)], narrow);
    const layout = composeProject(base, new Map([['a', empty], ['b', empty]]), narrow);
    const blank = execution([], 'done').anchors;
    for (const anchors of [new Map(), new Map([['a', handoffAnchors(base.latest!.task)], ['b', blank]])]) {
      const { d, fromNode, toNode } = handoffPath(layout.edges[0], layout, anchors, narrow);
      assert.equal(fromNode, undefined);
      assert.equal(toNode, undefined);
      assert.ok(d.startsWith(narrow ? 'M 114 202 ' : 'M 160 272 '), d);
      assert.ok(d.endsWith(narrow ? ' L 109 306' : ' L 121 434'), d);
      avoids(d, []);
    }
  }
});

test('when filters leave a branch before the first visible trunk, entry comes around the bottom rail', () => {
  const dispatch = { ...fields('dispatch'), type: 'decision' as const };
  const branches = ['a', 'b', 'c'].map(id => ({ ...progress(id), parent_id: 'dispatch' }));
  const reports = [start, dispatch, ...branches];
  const options: ProjectionOptions = { visibleNodeKinds: new Set(['attempt', 'progress']) };
  assert.deepEqual(execution(reports, 'running', options).anchors, {});
  for (const narrow of [false, true]) {
    const { scene, anchors } = execution([...reports, progress('trunk')], 'running', options, narrow);
    const skeleton = layoutProject([summary('a', 1), summary('b', 2)], narrow);
    const layout = composeProject(skeleton, new Map([['b', scene.bounds]]), narrow);
    const { origin } = layout.slots.get('b')!;
    const { d, toNode } = handoffPath(layout.edges[0], layout, new Map([['b', anchors]]), narrow);
    assert.equal(toNode, 'trunk');
    assert.ok(anchors.entry!.points.length > 1);
    avoids(d, [...scene.tiles.values()].filter(tile => tile.id !== toNode).map(tile =>
      ({ x: tile.x + origin.x, y: tile.y + origin.y, width: tile.width, height: tile.height })));
  }
});

test('the approach to an execution node opens progressively with the clip and reverses continuously', () => {
  const skeleton = layoutProject([summary('a', 1), summary('b', 2)]);
  const { scene, anchors } = execution([start, progress('work'), finish], 'done');
  const local = new Map([['a', anchors], ['b', anchors]]);
  const startPose = composeProject(skeleton, new Map());
  const endPose = composeProject(skeleton, new Map([['a', scene.bounds], ['b', scene.bounds]]));
  const loading = composeProject(skeleton, new Map([['a', empty], ['b', empty]]));
  const pending = { shell: 1, content: 0 };
  assert.deepEqual(handoffPath(loading.edges[0], loading, local, false, new Map([['a', pending], ['b', pending]])),
    handoffPath(loading.edges[0], loading, new Map()));
  const paths = new Set<string>();
  for (const u of [0, .25, .5, .75, .875, 1]) {
    const pose = interpolateProject(startPose, endPose, u);
    const phase = { shell: u, content: u };
    const reveal = new Map([['a', phase], ['b', phase]]);
    const path = handoffPath(pose.edges[0], pose, local, false, reveal);
    const reverse = interpolateProject(pose, startPose, 0);
    assert.deepEqual(handoffPath(reverse.edges[0], reverse, local, false, reveal), path);
    assert.equal(path.fromNode, u === 1 ? 'finish' : undefined);
    assert.equal(path.toNode, u === 1 ? 'start' : undefined);
    avoids(path.d, []);
    paths.add(path.d);
  }
  assert.equal(paths.size, 6);
});

test('handoffs detour around a lower sibling and enter the next task below its stage label', () => {
  for (const narrow of [false, true]) {
    const skeleton = layoutProject([summary('a', 1), summary('b', 2)], narrow);
    const { scene, anchors } = execution([start, progress('dispatch'),
      { ...progress('accepted'), parent_id: 'dispatch', outcome: 'adopted' },
      { ...progress('rejected'), parent_id: 'dispatch', outcome: 'dropped' }], 'done', {}, narrow);
    assert.equal(anchors.exit?.tile.id, 'accepted');
    assert.ok(anchors.exit!.points.length > 1);
    const originMap = new Map([['a', scene.bounds], ['b', scene.bounds]]);
    const layout = composeProject(skeleton, originMap, narrow);
    const { d, fromNode, toNode } = handoffPath(layout.edges[0], layout, new Map([['a', anchors], ['b', anchors]]), narrow);
    assert.equal(fromNode, 'accepted');
    assert.equal(toNode, 'start');
    for (const [id, slot] of layout.slots) {
      const boxes = [...scene.tiles.values()].filter(tile => tile.id !== (id === 'a' ? fromNode : toNode));
      const labels = scene.frames.map(frame => ({ ...frame, height: narrow ? 48 : 54 }));
      avoids(d, [...boxes, ...labels].map(box => ({ x: box.x + slot.origin.x, y: box.y + slot.origin.y,
        width: box.width, height: box.height })));
    }
  }
});

test('collapse recovery counts each exposed pixel once on both sides of overlapping controls', () => {
  const viewport = { x: 4, y: 8, width: 48, height: 36 };
  const dock = { left: 13, top: 25, right: 38, bottom: 39 };
  const minimap = { left: 36, top: 33, right: 60, bottom: 50 };
  const inspector = { left: -2, top: 0, right: 18, bottom: 32 };
  for (const overlays of [[dock], [dock, minimap, inspector], [inspector, minimap, dock]]) {
    const regions = projectSafeRegions(viewport, overlays);
    assert.ok(regions.every((box, i) => !i || box.width * box.height <= regions[i - 1].width * regions[i - 1].height));
    for (let y = 0; y < 52; y++) for (let x = 0; x < 64; x++) {
      const visible = x >= 4 && x < 52 && y >= 8 && y < 44 &&
        !overlays.some(r => x >= r.left && x < r.right && y >= r.top && y < r.bottom);
      const hits = regions.filter(r => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height);
      assert.equal(hits.length, Number(visible), 'pixel ' + x + ',' + y);
    }
  }
  assert.deepEqual(projectSafeRegions(viewport, [{ left: 0, top: 0, right: 60, bottom: 50 }]), []);
});

test('screen headers stay inside the safe viewport, avoid overlap and hide offscreen', () => {
  const safe = { left: 16, top: 82, right: 304, bottom: 480 };
  const slot = { x: 0, y: 100, width: 2000, height: 300 };
  const bar = (x: number, y: number, zoom = 1, placed?: Box[]) =>
    headerBox(slot, { x, y, zoom }, safe, 36, placed);
  assert.deepEqual(bar(-1350, -100), { x: 16, y: 86, width: 288, height: 36 });
  assert.deepEqual(bar(240, 0), { x: 124, y: 108, width: 180, height: 36 });
  assert.deepEqual(bar(80, 0), { x: 80, y: 108, width: 224, height: 36 });
  assert.deepEqual(bar(-1770, 0), { x: 16, y: 108, width: 214, height: 36 });
  assert.equal(headerBox(slot, { x: 0, y: 0, zoom: 1 }, { ...safe, right: 170 }, 36)?.width, 154);
  assert.deepEqual(bar(20, 100, .08), { x: 16, y: 90, width: 180, height: 36 });
  assert.equal(bar(0, 0, 1, [{ x: 40, y: 84, width: 180, height: 36 }])?.y, 124);
  assert.equal(bar(0, 350)?.y, 444);
  assert.equal(bar(0, -290), undefined);
  assert.equal(bar(0, 360), undefined);
  assert.equal(bar(-1940, 0), undefined);
  assert.equal(bar(260, 0), undefined);
});

test('sticky headers share a row when X intervals are disjoint and stay usable in tiny projections', () => {
  const safe = { left: 0, top: 0, right: 1200, bottom: 500 };
  const slot = { x: 50, y: 50, width: 330, height: 350 };
  const view = { x: 0, y: 0, zoom: 1 };
  const first = headerBox(slot, view, safe, 38)!;
  const inset = headerBox(slot, view, safe, 38, [], 32)!;
  assert.equal(inset.x, first.x + 32);
  assert.equal(inset.width, first.width - 64);
  const side = headerBox({ ...slot, x: 430 }, view, safe, 38, [first])!;
  assert.equal(side.y, first.y);
  const overlap = headerBox({ ...slot, x: 300 }, view, safe, 38, [first, side])!;
  assert.ok(overlap.y >= side.y + side.height);
  const tiny = headerBox(slot, { x: 310, y: 60, zoom: .05 }, safe, 38, [overlap, first])!;
  assert.equal(tiny.width, 180);
  assert.ok(tiny.y >= overlap.y + overlap.height);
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
