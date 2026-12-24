import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { minimapVisible } from '../web/minimap.js';
import { mergeModules, mergeSettings, parseCanvasSettings, parseHistoryView, parseModules,
  projectFingerprint, resolveInitialHistoryMode, setupCanvasSettings, setupFeaturedTrees,
  setupPreferences } from '../web/preferences.js';
import { projectTreeFingerprint } from '../web/sidebar.js';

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

const featuredKey = 'sitrepd:featured-trees';
const sample = projectTreeFingerprint('sample');

function storage(t: TestContext) {
  const data = new Map<string, string>();
  const writes: string[] = [];
  let blocked = false;
  const mock = (key: string, value: unknown) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  };
  mock('window', new EventTarget());
  mock('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem(key: string, value: string) { data.set(key, value); writes.push(key); },
    removeItem(key: string) {
      if (blocked) throw new Error('storage unavailable');
      data.delete(key);
    },
  });
  return { data, writes, mock, blockDeletes(value: boolean) { blocked = value; } };
}

test('failed deletes mask stale readable values, and Featured commits preserve concurrent pins in one write', t => {
  const { data, writes, mock, blockDeletes } = storage(t);
  const warning = { hidden: true };
  mock('document', { getElementById: () => warning });
  blockDeletes(true);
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
  blockDeletes(false);
  store.commit(defaults, false, true);
  assert.equal(warning.hidden, true);
  const featured = setupFeaturedTrees(() => {});
  data.set(featuredKey, JSON.stringify({ v: 1, maxTrees: 9, pins: [sample] }));
  featured.commitFeatured({ maxTrees: 20, restoreAuto: false });
  assert.deepEqual(featured.read(), { v: 1, maxTrees: 20, pins: [sample] });
  featured.commitFeatured({ maxTrees: 1, restoreAuto: true });
  assert.deepEqual(featured.read(), { v: 1, maxTrees: 1, pins: null });
  assert.equal(writes.filter(item => item === featuredKey).length, 2);
});

// Exercise the actual dialog handlers. Module rows and icons need only a small DOM shell.
function settingsDialog(t: TestContext) {
  const { data, writes, mock } = storage(t);
  class Control {
    open = false;
    disabled = false;
    value = '';
    textContent = '';
    children: Control[] = [];
    onclick!: () => void;
    onchange!: () => void;
    showModal() { this.open = true; }
    close() { this.open = false; }
    replaceChildren(...rows: Control[]) { this.children = rows; }
    querySelector() { return new Control(); }
    querySelectorAll() { return [new Control(), new Control()]; }
    setAttribute() {}
    add() {}
    append() {}
    prepend() {}
    before() {}
  }
  const controls = new Map<string, Control>();
  function control(id: string) {
    if (!controls.has(id)) controls.set(id, new Control());
    return controls.get(id)!;
  }
  mock('Node', Control);
  mock('Option', Control);
  mock('document', {
    body: { classList: { contains: () => false } },
    createElement: () => new Control(), createElementNS: () => new Control(),
    getElementById: control, querySelector: (selector: string) => control(selector.slice(1)),
  });
  let dialog: ReturnType<typeof setupPreferences> | undefined;
  const featured = setupFeaturedTrees(() => dialog?.syncFeatured());
  dialog = setupPreferences(setupCanvasSettings(() => {}), featured, () => {},
    selection => selection.pins === null ? 'auto' : String(selection.pins.length));
  function remote(maxTrees: number, pins: string[] | null) {
    data.set(featuredKey, JSON.stringify({ v: 1, maxTrees, pins }));
    window.dispatchEvent(Object.assign(new Event('storage'), { key: featuredKey }));
  }
  const limit = control('setting-featured-limit');
  return {
    limit, remote, featured, dialog, status: control('setting-featured-status'), auto: control('setting-featured-auto'),
    edit(value: string) { limit.value = value; limit.onchange(); },
    click(id: string) { control(id).onclick(); },
    writes: () => writes.filter(key => key === featuredKey).length,
  };
}

test('open settings sync untouched fields and a limit edit preserves newer project choices in one write', t => {
  const { limit, remote, featured, edit, click, auto, status, writes } = settingsDialog(t);
  remote(4, [sample]);
  click('settings');
  assert.equal(status.textContent, '1');
  remote(9, null);
  assert.equal(limit.value, '9');
  assert.equal(status.textContent, 'auto');
  assert.equal(auto.disabled, true);
  edit('4'); // Explicitly choose the value originally shown on open.
  const pins = [projectTreeFingerprint('peer'), sample];
  remote(20, pins);
  assert.equal(limit.value, '4');
  assert.equal(status.textContent, '2');
  assert.equal(auto.disabled, false);
  click('apply');
  assert.deepEqual(featured.read(), { v: 1, maxTrees: 4, pins });
  assert.equal(writes(), 1);
  click('settings');
  remote(6, null);
  click('apply');
  assert.equal(writes(), 1);
});

test('cancel and discard leave external selections intact and clear hidden status and draft flags', t => {
  const { remote, click, limit, status, edit, dialog, featured, writes } = settingsDialog(t);
  remote(8, [sample]);
  click('settings');
  edit('2');
  click('setting-featured-auto');
  remote(3, []);
  click('cancel');
  assert.equal(limit.value, '');
  assert.equal(status.textContent, '');
  assert.deepEqual(featured.read(), { v: 1, maxTrees: 3, pins: [] });
  click('settings');
  featured.setPinned(sample, true);
  assert.equal(status.textContent, '1');
  click('reset');
  dialog.discard();
  remote(12, [sample]);
  assert.equal(status.textContent, '');
  click('settings');
  remote(10, []);
  assert.equal(limit.value, '10');
  assert.equal(status.textContent, '0');
  click('apply');
  assert.equal(writes(), 1);
});

test('restoring automatic follows external limits while reset keeps both defaults until applied', t => {
  const { remote, click, limit, status, featured, writes } = settingsDialog(t);
  remote(3, [sample]);
  click('settings');
  click('setting-featured-auto');
  remote(6, []);
  assert.equal(status.textContent, 'auto');
  assert.equal(limit.value, '6');
  click('apply');
  assert.deepEqual(featured.read(), { v: 1, maxTrees: 6, pins: null });
  assert.equal(writes(), 1);
  click('settings');
  click('reset');
  remote(10, [sample]);
  assert.equal(limit.value, '5');
  assert.equal(status.textContent, 'auto');
  click('apply');
  assert.deepEqual(featured.read(), { v: 1, maxTrees: 5, pins: null });
  assert.equal(writes(), 2);
});
