import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setupNodeKinds } from '../web/preferences.js';
import { NODE_KINDS, type NodeKind } from '../web/projection.js';

const key = 'sitrepd:node-kinds';

function browser(t: TestContext, initial?: string) {
  const tab = new EventTarget();
  const notice = { hidden: true };
  const data = new Map<string, string>();
  if (initial !== undefined) data.set(key, initial);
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
  let current: ReadonlySet<NodeKind>;
  const save = setupNodeKinds(visible => { current = visible; });
  const sync = (name: string | null = key) => tab.dispatchEvent(Object.assign(new Event('storage'), { key: name }));
  return { storage, data, notice, save, sync, visible: () => [...current] };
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
