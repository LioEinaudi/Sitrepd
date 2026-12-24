import assert from 'node:assert/strict';
import { test } from 'node:test';
import { minimapVisible } from '../web/minimap.js';
import { mergeModules, mergeSettings, parseCanvasSettings, parseHistoryView, parseModules,
  projectFingerprint, resolveInitialHistoryMode, setupCanvasSettings, setupFeaturedTrees } from '../web/preferences.js';

const defaults = parseCanvasSettings(null);
const custom = { ...defaults, projectExpansion: 'remember', densityControl: 'per-task', entryCamera: 'fit',
  defaultHistoryView: 'full', minimapMode: 'hidden', showReminders: false } as const;

test('migration preserves valid partial records and rejects the entire record on an unexpected field or type', () => {
  const parse = (value: unknown) => parseCanvasSettings(JSON.stringify(value));
  const legacy = { v: 1, entryCamera: 'fit' };
  assert.deepEqual(parse(legacy), { ...defaults, entryCamera: 'fit' });
  for (const other of [{ densityControl: 'task' }, { projectExpansion: ['none'] }, { showReminders: true }, { extra: 1 }])
    assert.deepEqual(parse({ ...legacy, ...other }), defaults);
  assert.deepEqual(parse(custom), custom);
  for (const key of Object.keys(custom)) {
    for (const bad of [undefined, null, [], ['full'], 1, 'false', 'other']) {
      assert.deepEqual(parse({ ...custom, [key]: bad }), defaults, key);
    }
  }
  for (const value of [[], { ...custom, extra: 1 }, { ...custom, v: 3 }]) assert.deepEqual(parse(value), defaults);
});

test('only a versioned last live choice with no extra fields can seed Full', () => {
  const full = { v: 1, mode: 'full' };
  assert.equal(parseHistoryView(JSON.stringify(full)), 'full');
  for (const value of [null, { ...full, v: 2 }, { ...full, id: 1 }, { mode: 'full' }, { v: 1, mode: ['full'] }])
    assert.equal(parseHistoryView(JSON.stringify(value)), 'compact');
  assert.equal(parseHistoryView('{'), 'compact');
});

test('module preferences accept ordered subsets and reject unsafe or ambiguous rows as a whole', () => {
  const decisions = { id: 'decisions', visible: false };
  const parse = (value: unknown) => parseModules(JSON.stringify(value)).map(({ id, visible }) => ({ id, visible }));
  assert.deepEqual(parse([decisions]), [decisions, { id: 'problems', visible: true }, { id: 'requests', visible: false }]);
  for (const row of [decisions, null, { ...decisions, id: 'extra' }, { id: 'problems', visible: 0 },
    { id: 'problems', visible: false, extra: 1 }]) assert.deepEqual(parse([decisions, row]), parse([]));
  assert.deepEqual(parse({ rows: [decisions] }), parse([]));
});

test('merge keeps the latest unedited fields, module visibility and order independently', () => {
  assert.deepEqual(mergeSettings(defaults, { ...defaults, entryCamera: 'fit' },
    { ...custom, entryCamera: 'latest' }), custom);
  const rows = parseModules(null);
  const local = rows.map(m => ({ ...m }));
  local[0].visible = false;
  const peer = [rows[2], { ...rows[1], visible: false }, rows[0]];
  const result = [['requests', false], ['decisions', false], ['problems', false]];
  for (const [a, b] of [[local, peer], [peer, local]]) {
    assert.deepEqual(mergeModules(rows, a, b).map(m => [m.id, m.visible]), result);
  }
});

test('minimap visibility combines the screen size with a temporary choice in every mode', () => {
  for (const mode of ['auto', 'always', 'hidden'] as const) {
    for (const compact of [false, true]) {
      assert.equal(minimapVisible(mode, compact), mode === 'auto' ? !compact : mode === 'always');
      for (const choice of [false, true]) assert.equal(minimapVisible(mode, compact, choice), choice);
    }
  }
});

test('failed deletes mask stale readable values, and Featured commits preserve concurrent pins in one write', t => {
  const data = new Map<string, string>();
  const writes: string[] = [];
  const warning = { hidden: true };
  let blocked = true;
  const mock = (key: string, value: unknown) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  };
  mock('window', new EventTarget());
  mock('document', { getElementById: () => warning });
  mock('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem(key: string, value: string) { data.set(key, value); writes.push(key); },
    removeItem(key: string) {
      if (blocked) throw new Error('storage unavailable');
      data.delete(key);
    },
  });
  const key = projectFingerprint('sample');
  data.set('sitrepd:project-expanded', JSON.stringify({ v: 1, projects: { [key]: [] } }));
  data.set('sitrepd:last-history-view', JSON.stringify({ v: 1, mode: 'full' }));
  const store = setupCanvasSettings(() => {});
  const remember = { ...defaults, defaultHistoryView: 'remember' } as const;
  assert.deepEqual(store.expanded('sample'), []);
  assert.deepEqual(writes, []);
  store.commit(remember, false, true);
  assert.equal(store.expanded('sample'), undefined);
  assert.equal(resolveInitialHistoryMode(), 'compact');
  assert.equal(warning.hidden, false);
  blocked = false;
  store.commit(defaults, false, true);
  assert.equal(warning.hidden, true);
  const featured = setupFeaturedTrees(() => {});
  const featuredKey = 'sitrepd:featured-trees';
  data.set(featuredKey, JSON.stringify({ v: 1, maxTrees: 9, pins: [key] }));
  featured.commitFeatured({ maxTrees: 20, restoreAuto: false });
  assert.deepEqual(featured.read(), { v: 1, maxTrees: 20, pins: [key] });
  featured.commitFeatured({ maxTrees: 1, restoreAuto: true });
  assert.deepEqual(featured.read(), { v: 1, maxTrees: 1, pins: null });
  assert.equal(writes.filter(item => item === featuredKey).length, 2);
});
