import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setupFeaturedTrees, setupNodeKinds, type FeaturedTrees } from '../web/preferences.js';
import { NODE_KINDS, type NodeKind } from '../web/projection.js';
import { treeFingerprint } from '../web/sidebar.js';
import type { Summary } from '../web/ui.js';

const key = 'sitrepd:node-kinds';

function mockStorage(t: TestContext) {
  const tab = new EventTarget();
  const notice = { hidden: true };
  const data = new Map<string, string>();
  const storage = {
    blocked: false,
    getItem(name: string) {
      if (this.blocked) throw Error('Unavailable');
      return data.get(name) ?? null;
    },
    setItem(name: string, value: string) {
      if (this.blocked) throw Error('Unavailable');
      data.set(name, value);
    },
  };
  for (const [name, value] of Object.entries({
    window: tab, localStorage: storage, document: { getElementById: () => notice },
  })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, name, old);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  const sync = (name: string | null = key) => tab.dispatchEvent(Object.assign(new Event('storage'), { key: name }));
  return { storage, data, notice, sync };
}

function browser(t: TestContext, initial?: string) {
  const mock = mockStorage(t);
  if (initial !== undefined) mock.data.set(key, initial);
  let current: ReadonlySet<NodeKind>;
  const save = setupNodeKinds(visible => { current = visible; });
  return { ...mock, save, visible: () => [...current] };
}

test('node visibility rejects the entire invalid preference and defaults to all visible', t => {
  const { data, save, sync, visible } = browser(t, '{"v":1,"hidden":["start","invalid"]}');
  assert.deepEqual(visible(), NODE_KINDS);
  for (const value of [
    '{', 'null', '1', '[]', '{}', '{"v":1}', '{"v":"1","hidden":["start"]}', '{"v":2,"hidden":["start"]}',
    '{"v":1,"hidden":"start"}', '{"v":1,"hidden":["start","start"]}', '{"v":1,"hidden":["start","new"]}',
    '{"v":1,"hidden":["start",null]}', '{"v":1,"hidden":["start",1]}', '{"v":1,"hidden":["start"],"task":"x"}',
  ]) {
    save(new Set(['start']));
    assert.deepEqual(visible(), ['start']);
    data.set(key, value);
    sync();
    assert.deepEqual(visible(), NODE_KINDS, value);
  }
});

test('every visibility selection round trips in canonical order and reset writes an empty list', t => {
  const { data, save, sync, visible } = browser(t);
  for (let bits = 0; bits < 2 ** NODE_KINDS.length; bits++) {
    const selected = NODE_KINDS.filter((_, i) => bits & (1 << i));
    save(new Set([...selected].reverse()));
    const hidden = NODE_KINDS.filter(kind => !selected.includes(kind));
    assert.deepEqual([...data], [[key, JSON.stringify({ v: 1, hidden })]]);
    sync();
    assert.deepEqual(visible(), selected);
  }
  save(new Set());
  save();
  assert.equal(data.get(key), '{"v":1,"hidden":[]}');
  assert.deepEqual(visible(), NODE_KINDS);
});

test('a successful write retires the in-memory selection so other tabs can update it', t => {
  const { data, storage, notice, save, sync, visible } = browser(t);
  storage.blocked = true;
  save(new Set(['method']));
  sync();
  assert.deepEqual(visible(), ['method']);
  assert.equal(notice.hidden, false);
  storage.blocked = false;
  save(new Set(['result']));
  assert.equal(notice.hidden, true);
  data.set(key, '{"v":1,"hidden":["attempt","progress"]}');
  sync('sitrepd:modules');
  assert.deepEqual(visible(), ['result']);
  sync();
  assert.deepEqual(visible(), NODE_KINDS.filter(kind => kind !== 'attempt' && kind !== 'progress'));
  data.clear();
  sync(null);
  assert.deepEqual(visible(), NODE_KINDS);
});

test('another tab can replace or clear an unsaved selection once storage is readable', t => {
  const { data, storage, notice, save, sync, visible } = browser(t);
  for (const name of [key, null]) {
    storage.blocked = true;
    save(new Set(['decision']));
    sync(name);
    assert.deepEqual(visible(), ['decision']);
    assert.equal(notice.hidden, false);
    storage.blocked = false;
    if (name) data.set(key, '{"v":1,"hidden":["start"]}');
    else data.clear();
    sync(name);
    assert.deepEqual(visible(), name ? NODE_KINDS.slice(1) : NODE_KINDS);
    assert.equal(notice.hidden, true);
  }
});

const featuredKey = 'sitrepd:featured-trees';
const defaults = { v: 1, maxTrees: 5, pins: null };
const project = 'p:' + 'a'.repeat(43);
const task = 't:' + '-'.repeat(43);

function featuredBrowser(t: TestContext, initial?: string) {
  const mock = mockStorage(t);
  if (initial !== undefined) mock.data.set(featuredKey, initial);
  let current: FeaturedTrees;
  const controls = setupFeaturedTrees(value => { current = value; });
  return { ...mock, ...controls, value: () => current };
}

test('featured preferences reject invalid data as a whole without overwriting it', t => {
  const { data, sync, value } = featuredBrowser(t, '{');
  assert.deepEqual(value(), defaults);
  assert.equal(data.get(featuredKey), '{');
  const valid = { v: 1, maxTrees: 20, pins: [project, task] };
  for (const invalid of [
    null, 1, [], {}, { v: 1, maxTrees: 3 }, { ...valid, extra: true }, { ...valid, v: '1' }, { ...valid, v: 2 },
    ...[0, 21, 1.5, '5', true, null].map(maxTrees => ({ ...valid, maxTrees })),
    ...[task, {}, [task, task], [task, null], [123], [[project]], [project, 'bad'], [task.slice(1)],
      [task + '='], [task.slice(0, -1)], [task.replace('t:', 'x:')], [task.replace('-', '/')]]
      .map(pins => ({ ...valid, pins })),
  ]) {
    data.set(featuredKey, JSON.stringify(valid));
    sync(featuredKey);
    assert.deepEqual(value(), valid);
    const raw = JSON.stringify(invalid);
    data.set(featuredKey, raw);
    sync(featuredKey);
    assert.deepEqual(value(), defaults, raw);
    assert.equal(data.get(featuredKey), raw);
  }
});

test('pin capacity rejects excess entries without evicting old fingerprints', t => {
  const pins = Array.from({ length: 1024 }, (_, i) => 'p:' + String(i).padStart(43, '_'));
  const initial = JSON.stringify({ v: 1, maxTrees: 1, pins });
  const { data, sync, value, setPinned } = featuredBrowser(t, initial);
  assert.deepEqual(value().pins, pins);
  setPinned(task, true);
  assert.equal(data.get(featuredKey), initial);
  setPinned(pins[1], false);
  setPinned(task, true);
  assert.deepEqual(value().pins, [task, pins[0], ...pins.slice(2)]);
  data.set(featuredKey, JSON.stringify({ v: 1, maxTrees: 3, pins: [...pins, task] }));
  sync(featuredKey);
  assert.deepEqual(value(), defaults);
});

test('featured pins store only fingerprints and distinguish reused standalone task IDs', t => {
  const { data, sync, setPinned, setLimit, value, restore } = featuredBrowser(t);
  const row: Summary = {
    task_id: 'private-task', goal: 'private goal', actor: 'alice', status: 'running', next: null, version: 1,
    started_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
    stage_count: 1, open_problems: 0, closed_problems: 0,
  };
  const named = treeFingerprint({ ...row, project: 'private project' });
  const standalone = treeFingerprint(row);
  setPinned(row.task_id, true);
  setLimit(21);
  assert.equal(data.size, 0);
  setPinned(named, true);
  setPinned(standalone, true);
  setLimit(1);
  const raw = data.get(featuredKey)!;
  assert.deepEqual(JSON.parse(raw), { v: 1, maxTrees: 1, pins: [standalone, named] });
  assert.doesNotMatch(raw, /private|alice|2026-01-01/);
  assert.ok(!value().pins!.includes(treeFingerprint({ ...row, started_at: '2026-01-02T00:00:00Z' })));
  setPinned(named, false);
  setPinned(standalone, false);
  sync(featuredKey);
  assert.deepEqual(value(), { v: 1, maxTrees: 1, pins: [] });
  restore();
  sync(featuredKey);
  assert.deepEqual(value(), { v: 1, maxTrees: 1, pins: null });
});

test('featured edits use the latest data before a sibling storage event arrives', t => {
  const { data, sync, value, setPinned, setLimit, restore } = featuredBrowser(t);
  data.set(featuredKey, JSON.stringify({ v: 1, maxTrees: 3, pins: [task] }));
  sync(key);
  assert.deepEqual(value(), defaults);
  setPinned(project, true);
  assert.deepEqual(value(), { v: 1, maxTrees: 3, pins: [project, task] });
  data.set(featuredKey, JSON.stringify({ v: 1, maxTrees: 3, pins: [project] }));
  setLimit(8);
  assert.deepEqual(value(), { v: 1, maxTrees: 8, pins: [project] });
  data.set(featuredKey, JSON.stringify({ v: 1, maxTrees: 4, pins: null }));
  setPinned(project, false);
  assert.deepEqual(value(), { v: 1, maxTrees: 4, pins: null });
  data.set(featuredKey, JSON.stringify({ v: 1, maxTrees: 9, pins: [task] }));
  restore();
  assert.deepEqual(value(), { v: 1, maxTrees: 9, pins: null });
});

test('featured fallback lasts until a successful write, storage refresh or clear', t => {
  const { data, notice, storage, sync, value, setLimit, setPinned } = featuredBrowser(t);
  storage.blocked = true;
  setPinned(project, true);
  setLimit(4);
  sync(featuredKey);
  assert.deepEqual(value(), { v: 1, maxTrees: 4, pins: [project] });
  assert.equal(notice.hidden, false);
  storage.blocked = false;
  setPinned(task, true);
  assert.deepEqual(JSON.parse(data.get(featuredKey)!), { v: 1, maxTrees: 4, pins: [task, project] });
  assert.equal(notice.hidden, true);
  for (const name of [featuredKey, null]) {
    const before = value().pins;
    storage.blocked = true;
    setLimit(2);
    assert.deepEqual(value().pins, before);
    assert.equal(notice.hidden, false);
    storage.blocked = false;
    const remote = { v: 1, maxTrees: 7, pins: [task] };
    if (name) data.set(featuredKey, JSON.stringify(remote));
    else data.clear();
    sync(name);
    assert.deepEqual(value(), name ? remote : defaults);
    assert.equal(notice.hidden, true);
  }
});
