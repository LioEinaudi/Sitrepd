import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  isParentProject, projectSidebar, projectTreeFingerprint, sha256Base64Url, treeFingerprint, treeKey,
} from '../web/sidebar.js';
import type { Summary } from '../web/ui.js';

const automatic = { maxTrees: 5, pins: null };
const today = '2026-04-02T00:00:00Z';
const yesterday = '2026-04-01T00:00:00Z';
function row(task_id: string, values: Partial<Summary> = {}): Summary {
  return {
    task_id, actor: 'agent', goal: 'Review', version: 1, next: null, status: 'running',
    started_at: yesterday, updated_at: today, stage_count: 1, open_problems: 0, closed_problems: 0,
    ...values,
  };
}

test('synchronous SHA-256 matches standard vectors and emits unpadded Base64URL', () => {
  for (const [input, hex] of [
    ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
    ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
    ['abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'],
    ['a'.repeat(1_000_000), 'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0'],
  ]) {
    assert.equal(sha256Base64Url(input), Buffer.from(hex, 'hex').toString('base64url'));
  }
});

test('project grouping and fingerprints preserve raw whitespace, punctuation, case and Unicode', () => {
  const names = [' 团队:Cases:🍎 ', 'work', 'Work', ' work', 'work ', '  ', 'é', 'e\u0301'];
  const tasks = names.map((project, i) => row(String(i), { project, parent_task: 'root' }));
  const { projects } = projectSidebar(tasks, automatic, 'featured', '');
  assert.deepEqual(projects.map(tree => tree.project), names);
  names.forEach((project, i) => {
    const digest = createHash('sha256').update(JSON.stringify(['sitrepd:featured:v1', 'project', project]))
      .digest('base64url');
    assert.equal(isParentProject(tasks[i]), true);
    assert.equal(treeKey(tasks[i]), 'project:' + project);
    assert.equal(projects[i].fingerprint, 'p:' + digest);
    assert.equal(projectTreeFingerprint(project), treeFingerprint(row('new', { project, started_at: today })));
  });
});

test('standalone tasks never trigger a digest, even in manual mode or spread into search results', t => {
  const tasks = [undefined, '', null, 1, ['name']].map((project, i) =>
    row(String(i), { project: project as string, parent_task: 'root', status: i === 0 ? 'waiting' : 'running' }));
  const encode = t.mock.method(TextEncoder.prototype, 'encode');
  for (const task of tasks) {
    assert.equal(isParentProject(task), false);
    assert.equal(treeFingerprint(task), '');
  }
  for (const pins of [null, ['t:' + 'a'.repeat(43)]]) {
    const prefs = { maxTrees: 1, pins };
    const result = projectSidebar(tasks, prefs, 'featured', '');
    assert.deepEqual(result.projects, []);
    assert.deepEqual(result.trees, []);
    assert.equal(result.featuredCount, 0);
    assert.equal(result.totalCount, tasks.length);
    const search = projectSidebar(tasks, prefs, 'featured', 'review');
    assert.deepEqual(search.trees.map(tree => tree.key), tasks.map(task => 'task:' + task.task_id));
    assert.ok(search.trees.every(tree => tree.project === null && tree.fingerprint === '' && !tree.pinned));
  }
  assert.equal(encode.mock.callCount(), 0);
});

test('project digests are lazy and shared across members, candidates and results', t => {
  const tasks = [row('a', { project: 'work' }), row('b', { project: 'work' }), row('other')];
  const fp = projectTreeFingerprint('work');
  const encode = t.mock.method(TextEncoder.prototype, 'encode');
  const auto = projectSidebar(tasks, automatic, 'featured', '');
  assert.equal(encode.mock.callCount(), 0);
  assert.equal(auto.trees[0].fingerprint, fp);
  assert.equal(auto.projects[0].fingerprint, fp);
  assert.equal(encode.mock.callCount(), 1);
  const result = projectSidebar(tasks, { maxTrees: 1, pins: [fp] }, 'featured', 'review');
  assert.equal(result.trees[0].fingerprint, fp);
  assert.equal(result.projects[0].fingerprint, fp);
  assert.equal(encode.mock.callCount(), 2);
});

test('each project and standalone task counts once regardless of parent links', () => {
  const members = Array.from({ length: 100 }, (_, i) => row('child-' + i, { project: 'x:y', parent_task: 'root' }));
  const root = row('root');
  const child = row('x:y', { parent_task: 'child-0' });
  const tasks = Object.freeze([root, ...members, child]);
  const result = projectSidebar(tasks, automatic, 'all', '');
  assert.equal(result.totalCount, 3);
  assert.equal(result.featuredCount, 1);
  assert.deepEqual(result.projects, [result.trees[1]]);
  assert.deepEqual(result.trees.map(tree => tree.key), ['task:root', 'project:x:y', 'task:x:y']);
  assert.deepEqual(result.trees[1].rows, members);
});

test('automatic selection ranks the best project member by status, recency, start time and ID', () => {
  const tasks = [
    row('terminal', { status: 'done', project: 'work' }),
    row('failed', { status: 'failed', project: 'f' }), row('done', { status: 'done', project: 'd' }),
    row('cancelled', { status: 'cancelled', project: 'c' }),
    row('z', { project: 'z' }), row('a', { project: 'a' }), row('first', { project: 'first', started_at: today }),
    row('stale', { project: 'stale', updated_at: '2026-04-02T01:00:00+02:00' }),
    row('waiting', { status: 'waiting' }), row('running', { started_at: today }),
    row('request', { status: 'waiting', project: 'work', updated_at: yesterday }),
  ];
  const result = projectSidebar(tasks, automatic, 'featured', '');
  assert.deepEqual(result.trees.map(tree => tree.project), ['work', 'first', 'a', 'z', 'stale']);
  assert.deepEqual(result.trees[0].rows, [tasks[0], tasks.at(-1)]);
  const full = projectSidebar(tasks, { ...automatic, maxTrees: 20 }, 'featured', '');
  assert.equal(full.featuredCount, 8);
  assert.deepEqual(full.trees.slice(-3).map(tree => tree.project), ['c', 'd', 'f']);
});

test('manual selection shows all 21 present projects in pin order with an automatic limit of one', () => {
  const tasks = Array.from({ length: 21 }, (_, i) => row('task-' + i, { project: 'work-' + i }));
  const selected = tasks.toReversed().map(treeFingerprint);
  const prefs = { maxTrees: 1, pins: Object.freeze(selected) };
  const result = projectSidebar(tasks, prefs, 'featured', '');
  assert.equal(result.featuredCount, 21);
  assert.deepEqual(result.trees.map(tree => tree.fingerprint), selected);
  assert.ok(result.trees.every(tree => tree.pinned));
  const all = projectSidebar(tasks, prefs, 'all', '');
  assert.deepEqual(all.trees.map(tree => tree.key), tasks.map(treeKey));
  assert.deepEqual(all.projects.map(tree => tree.project), tasks.map(task => task.project));
  const restored = projectSidebar(tasks, { ...prefs, pins: null }, 'featured', '');
  assert.deepEqual(restored.trees.map(tree => tree.key), ['project:work-0']);
});

test('manual selection tolerates absent, duplicate and legacy task pins and keeps an empty selection', () => {
  const tasks = [row('a', { project: 'work' }), row('b', { project: 'team' }), row('c')];
  const [first, second] = tasks.map(treeFingerprint);
  const selection = (pins: readonly string[], rows = tasks) =>
    projectSidebar(rows, { maxTrees: 1, pins }, 'featured', '').trees.map(tree => tree.project);
  assert.deepEqual(selection([]), []);
  assert.deepEqual(selection([second]), ['team']);
  const pins = Object.freeze([second, 't:' + 'a'.repeat(43), first, second]);
  assert.deepEqual(selection(pins, [tasks[0]]), ['work']);
  assert.deepEqual(selection(pins), ['team', 'work']);
});

test('search filters individual children without changing candidates, auto markers, pins or counts', () => {
  const tasks = [
    row('featured', { project: 'Work' }), row('hidden', { project: 'Docs', actor: 'Maya', goal: 'Translate' }),
    row('other', { project: 'Docs', status: 'waiting' }), row('solo'),
  ];
  const prefs = { maxTrees: 1, pins: [treeFingerprint(tasks[0])] };
  for (const query of ['  HiD ', 'AYA', 'late', 'docs', 'solo']) {
    const result = projectSidebar(tasks, prefs, 'featured', query, 'hidden');
    assert.equal(result.searchingAll, true);
    assert.equal(result.activeOutside, false);
    assert.equal(result.featuredCount, 1);
    assert.equal(result.totalCount, 3);
    assert.deepEqual(result.projects.map(tree => [tree.project, tree.autoSelected, tree.pinned, tree.rows.length]), [
      ['Work', false, true, 1], ['Docs', true, false, 2],
    ]);
    const rows = query === 'docs' ? tasks.slice(1, 3) : [query === 'solo' ? tasks[3] : tasks[1]];
    assert.deepEqual(result.trees.map(tree => tree.rows), [rows]);
    assert.equal(result.trees[0].autoSelected, query !== 'solo');
  }
  const auto = projectSidebar(tasks, { maxTrees: 1, pins: null }, 'featured', 'work');
  assert.deepEqual(auto.projects.map(tree => tree.autoSelected), [false, true]);
  assert.equal(auto.featuredCount, 1);
  assert.equal(projectSidebar(tasks, prefs, 'all', 'docs').searchingAll, false);
  assert.deepEqual(projectSidebar(tasks, prefs, 'featured', '  ').trees[0].rows, [tasks[0]]);
});

test('the locator resolves the selected task before falling back to an existing project', () => {
  const tasks = [row('visible', { project: 'team' }), row('hidden', { project: 'work' }), row('solo')];
  const prefs = { maxTrees: 1, pins: [treeFingerprint(tasks[0])] };
  const outside = (selected?: string, project?: string) =>
    projectSidebar(tasks, prefs, 'featured', '', selected, project).activeOutside;
  assert.equal(outside('visible', 'work'), false);
  assert.equal(outside('hidden', 'team'), true);
  assert.equal(outside('solo', 'team'), true);
  assert.equal(outside('gone', 'work'), true);
  assert.equal(outside('', 'work'), true);
  assert.equal(outside('gone', 'team'), false);
  assert.equal(outside('gone', 'unknown'), false);
  assert.equal(projectSidebar(tasks, prefs, 'all', '', 'hidden').activeOutside, false);
});
