import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { projectSidebar, sha256Base64Url, treeFingerprint, treeKey } from '../web/sidebar.js';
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

test('fingerprints preserve exact UTF-8 names and distinguish reused standalone IDs', () => {
  const digest = (...parts: string[]) => createHash('sha256')
    .update(JSON.stringify(['sitrepd:featured:v1', ...parts])).digest('base64url');
  const project = ' 团队:Cases:🍎 ';
  const member = row('abc', { project });
  assert.equal(treeKey(member), 'project:' + project);
  assert.equal(treeFingerprint(member), 'p:' + digest('project', project));
  assert.equal(treeFingerprint(member), treeFingerprint(row('xyz', { project, started_at: today })));
  const task = row('abc');
  assert.equal(treeFingerprint(task), 't:' + digest('task', 'abc', yesterday));
  const replacement = row('abc', { started_at: today });
  const pins = [treeFingerprint(task)];
  assert.equal(projectSidebar([replacement], { maxTrees: 5, pins }, 'featured', '').featuredCount, 0);
});

test('each project and standalone task counts once regardless of parent links', () => {
  const members = Array.from({ length: 100 }, (_, i) => row('child-' + i, { project: 'x:y', parent_task: 'root' }));
  const root = row('root');
  const child = row('x:y', { parent_task: 'child-0' });
  const tasks = Object.freeze([root, ...members, child]);
  const result = projectSidebar(tasks, automatic, 'all', '');
  assert.equal(result.totalCount, 3);
  assert.equal(result.featuredCount, 3);
  assert.deepEqual(result.trees.map(tree => tree.key), ['task:root', 'project:x:y', 'task:x:y']);
  assert.deepEqual(result.trees[1].rows, members);
});

test('automatic selection ranks the best project member by status, recency, start time and ID', () => {
  const tasks = [
    row('terminal', { status: 'done', project: 'work' }),
    row('failed', { status: 'failed' }), row('done', { status: 'done' }), row('cancelled', { status: 'cancelled' }),
    row('z'), row('a'), row('first', { started_at: today }),
    row('stale', { updated_at: '2026-04-02T01:00:00+02:00' }),
    row('request', { status: 'waiting', project: 'work', updated_at: yesterday }),
  ];
  const result = projectSidebar(tasks, automatic, 'featured', '');
  assert.deepEqual(result.trees.map(tree => tree.key), ['project:work', 'task:first', 'task:a', 'task:z', 'task:stale']);
  assert.deepEqual(result.trees[0].rows, [tasks[0], tasks.at(-1)]);
  const full = projectSidebar(tasks, { ...automatic, maxTrees: 20 }, 'featured', '');
  assert.deepEqual(full.trees.slice(-3).map(tree => tree.key), ['task:cancelled', 'task:done', 'task:failed']);
});

test('manual selection skips missing pins, preserves overflow and leaves All in canonical order', () => {
  const tasks = [row('a'), row('b', { project: 'team' }), row('c'), row('d')];
  const missing = row('old');
  const pins = Object.freeze([missing, tasks[2], tasks[1], tasks[0]].map(treeFingerprint));
  const featured = (maxTrees: number, rows = tasks) =>
    projectSidebar(rows, { maxTrees, pins }, 'featured', '').trees.map(tree => tree.key);
  assert.deepEqual(featured(2), ['task:c', 'project:team']);
  assert.deepEqual(featured(1), ['task:c']);
  assert.deepEqual(featured(3), ['task:c', 'project:team', 'task:a']);
  assert.deepEqual(featured(2, [...tasks, missing]), ['task:old', 'task:c']);
  const all = projectSidebar(tasks, { maxTrees: 2, pins }, 'all', '');
  assert.equal(all.overflowCount, 1);
  assert.deepEqual(all.trees.map(tree => [tree.key, tree.pinned, tree.overLimit]), [
    ['task:a', true, true], ['project:team', true, false], ['task:c', true, false], ['task:d', false, false],
  ]);
  for (const pins of [[], [treeFingerprint(missing)]]) {
    assert.deepEqual(projectSidebar(tasks, { maxTrees: 5, pins }, 'featured', '').trees, []);
  }
});

test('search includes unpinned trees, filters individual children and preserves the counts', () => {
  const tasks = [
    row('featured'), row('hidden', { project: 'Docs', actor: 'Maya', goal: 'Translate' }),
    row('other', { project: 'Docs' }),
  ];
  const prefs = { maxTrees: 1, pins: [treeFingerprint(tasks[0])] };
  for (const query of ['  HiD ', 'AYA', 'late', 'docs']) {
    const result = projectSidebar(tasks, prefs, 'featured', query, 'hidden');
    assert.equal(result.searchingAll, true);
    assert.equal(result.activeOutside, false);
    assert.equal(result.featuredCount, 1);
    assert.equal(result.totalCount, 2);
    assert.deepEqual(result.trees.map(tree => tree.rows), [query === 'docs' ? tasks.slice(1) : [tasks[1]]]);
  }
  assert.equal(projectSidebar(tasks, prefs, 'all', 'docs').searchingAll, false);
  assert.deepEqual(projectSidebar(tasks, prefs, 'featured', '  ').trees[0].rows, [tasks[0]]);
});

test('the locator resolves the selected task before falling back to an existing project', () => {
  const tasks = [row('visible'), row('hidden', { project: 'work' })];
  const prefs = { maxTrees: 1, pins: [treeFingerprint(tasks[0])] };
  const outside = (selected?: string, project?: string) =>
    projectSidebar(tasks, prefs, 'featured', '', selected, project).activeOutside;
  assert.equal(outside('visible', 'work'), false);
  assert.equal(outside('hidden'), true);
  assert.equal(outside('gone', 'work'), true);
  assert.equal(outside('', 'work'), true);
  assert.equal(outside('gone', 'unknown'), false);
  assert.equal(projectSidebar(tasks, prefs, 'all', '', 'hidden').activeOutside, false);
});
