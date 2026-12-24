import { bindShell, t } from './i18n.js';
import { NODE_KINDS, type NodeKind } from './projection.js';
import { registry } from './registry.js';
import { sha256Base64Url } from './sidebar.js';
import { button, el, icon, type Detail, type Summary } from './ui.js';

const fallback = new Map<string, string>();
const settingsKey = 'sitrepd:modules';
function clearFallback(key: string) {
  if (fallback.delete(key) && !fallback.size) document.getElementById('storage')!.hidden = true;
}
function get(key: string, refresh = false, unavailable: string | null = null) {
  if (!refresh && fallback.has(key)) return fallback.get(key)!;
  try {
    const value = localStorage.getItem(key);
    if (refresh) clearFallback(key);
    return value;
  } catch { return fallback.get(key) ?? unavailable; }
}
function save(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
    clearFallback(key);
  }
  catch {
    fallback.set(key, value);
    document.getElementById('storage')!.hidden = false;
  }
}

const canvasKey = 'sitrepd:canvas-settings';
const expandedKey = 'sitrepd:project-expanded';
const expansionLimit = 32;
export type CanvasSettings = {
  v: 1;
  projectExpansion: 'latest' | 'none' | 'remember';
  densityControl: 'global' | 'per-task';
  entryCamera: 'latest' | 'fit';
};

export function parseCanvasSettings(raw: string | null): CanvasSettings {
  const settings: CanvasSettings = { v: 1, projectExpansion: 'latest', densityControl: 'global', entryCamera: 'latest' };
  try {
    const value = JSON.parse(raw ?? 'null');
    if (value?.v !== 1 || Object.keys(value).some(key => !Object.hasOwn(settings, key))) return settings;
    if (value.projectExpansion === 'none' || value.projectExpansion === 'remember')
      settings.projectExpansion = value.projectExpansion;
    if (value.densityControl === 'per-task') settings.densityControl = value.densityControl;
    if (value.entryCamera === 'fit') settings.entryCamera = value.entryCamera;
  } catch { /* Malformed preferences use the defaults. */ }
  return settings;
}

export function projectFingerprint(project: string) {
  return 'p:' + sha256Base64Url(project);
}

export function slotFingerprint(project: string, id: string, started: string) {
  return 'e:' + sha256Base64Url(project + '\0' + id + '\0' + started);
}

export function parseExpandedProjects(raw: string | null): Map<string, string[]> {
  try {
    const value = JSON.parse(raw ?? 'null');
    if (value?.v === 1 && Object.keys(value).length === 2 &&
        value.projects && typeof value.projects === 'object' && !Array.isArray(value.projects)) {
      const entries = Object.entries<string[]>(value.projects);
      if (entries.length <= expansionLimit && entries.every(([key, slots]) =>
        /^p:[A-Za-z0-9_-]{43}$/.test(key) && Array.isArray(slots) && slots.length <= expansionLimit &&
        slots.every(fp => typeof fp === 'string' && /^e:[A-Za-z0-9_-]{43}$/.test(fp)) &&
        new Set(slots).size === slots.length)) return new Map(entries);
    }
  } catch { /* Never copy unvalidated data into a new preference. */ }
  return new Map();
}

export function setupCanvasSettings(update: (expansionChanged: boolean) => void) {
  let settings = parseCanvasSettings(get(canvasKey));
  window.addEventListener('storage', event => {
    if (event.key && event.key !== canvasKey && event.key !== expandedKey) return;
    if (event.key !== expandedKey) settings = parseCanvasSettings(get(canvasKey, true));
    if (event.key !== canvasKey) get(expandedKey, true);
    update(event.key !== canvasKey);
  });
  return {
    get settings() { return settings; },
    set(change: Partial<Omit<CanvasSettings, 'v'>>) {
      settings = parseCanvasSettings(JSON.stringify({ ...parseCanvasSettings(get(canvasKey)), ...change }));
      save(canvasKey, JSON.stringify(settings));
      update(false);
    },
    expanded(project: string) {
      return parseExpandedProjects(get(expandedKey)).get(projectFingerprint(project));
    },
    remember(project: string, rows: readonly Summary[]) {
      const projects = parseExpandedProjects(get(expandedKey));
      const key = projectFingerprint(project);
      const slots = rows.slice(-expansionLimit).map(row => slotFingerprint(project, row.task_id, row.started_at));
      projects.delete(key);
      projects.set(key, slots);
      save(expandedKey, JSON.stringify({ v: 1, projects: Object.fromEntries([...projects].slice(-expansionLimit)) }));
    },
  };
}

const featuredKey = 'sitrepd:featured-trees';
export const MAX_PINS = 1024;
export const MAX_TREES = 20;
export type FeaturedTrees = { v: 1; maxTrees: number; pins: string[] | null };

function validLimit(n: number) {
  return Number.isSafeInteger(n) && n >= 1 && n <= MAX_TREES;
}

function validPin(value: unknown) {
  return typeof value === 'string' && /^[pt]:[A-Za-z0-9_-]{43}$/.test(value);
}

function featuredTrees(raw: string | null): FeaturedTrees {
  try {
    const value = JSON.parse(raw ?? 'null');
    if (value?.v === 1 && Object.keys(value).length === 3 && validLimit(value.maxTrees)) {
      const { pins } = value;
      if (pins === null || (Array.isArray(pins) && pins.length <= MAX_PINS &&
          pins.every(validPin) && new Set(pins).size === pins.length)) return value;
    }
  } catch { /* Ignore malformed browser data. */ }
  return { v: 1, maxTrees: 5, pins: null };
}

export function setupFeaturedTrees(update: (value: FeaturedTrees) => void) {
  // Reread before edits in case a storage event is pending. Keep the last snapshot
  // only if access fails, so an actual removal still restores the defaults.
  let snapshot: string | null = null;
  function read(refresh = false) {
    snapshot = get(featuredKey, refresh, snapshot);
    return featuredTrees(snapshot);
  }
  function commit(value: FeaturedTrees) {
    snapshot = JSON.stringify(value);
    save(featuredKey, snapshot);
    update(value);
  }
  window.addEventListener('storage', event => {
    if (event.key === featuredKey || event.key === null) update(read(true));
  });
  update(read());
  return {
    setLimit(maxTrees: number) {
      if (validLimit(maxTrees)) commit({ ...read(), maxTrees });
    },
    setPinned(fp: string, pinned: boolean) {
      const latest = read();
      const pins = latest.pins ?? [];
      if (!validPin(fp) || pins.includes(fp) === pinned || (pinned && pins.length >= MAX_PINS)) {
        return update(latest);
      }
      commit({ ...latest, pins: pinned ? [fp, ...pins] : pins.filter(pin => pin !== fp) });
    },
    restore() {
      commit({ ...read(), pins: null });
    },
  };
}

const kindsKey = 'sitrepd:node-kinds';

function visibleNodeKinds(raw: string | null) {
  const visible = new Set(NODE_KINDS);
  try {
    const value = JSON.parse(raw ?? 'null');
    if (value?.v === 1 && Array.isArray(value.hidden) && Object.keys(value).length === 2) {
      // Deletion rejects unknown keys and duplicates without coercion.
      for (const kind of value.hidden) if (!visible.delete(kind)) return new Set(NODE_KINDS);
    }
  } catch { /* Ignore malformed browser data. */ }
  return visible;
}

export function setupNodeKinds(update: (visible: ReadonlySet<NodeKind>, reset: boolean) => void) {
  window.addEventListener('storage', event => {
    if (event.key === kindsKey || event.key === null) update(visibleNodeKinds(get(kindsKey, true)), false);
  });
  update(visibleNodeKinds(get(kindsKey)), false);
  return (selection?: ReadonlySet<NodeKind>) => {
    const visible = selection ?? new Set(NODE_KINDS);
    const hidden = NODE_KINDS.filter(kind => !visible.has(kind));
    save(kindsKey, JSON.stringify({ v: 1, hidden }));
    update(visible, !selection);
  };
}

export function setupLanguage(refresh: () => void) {
  const key = 'sitrepd:lang';
  const toggle = document.getElementById('lang-toggle')!;
  const translate = bindShell();
  function sync() {
    const saved = get(key);
    translate(saved === 'zh' ? 'zh' : 'en');
    toggle.textContent = t('EN', '中');
    toggle.title = t('切换到英文', 'Switch to Chinese');
    toggle.setAttribute('aria-label', toggle.title);
    refresh();
  }
  toggle.onclick = () => {
    save(key, t('en', 'zh'));
    sync();
  };
  window.addEventListener('storage', e => {
    if (e.key === key || e.key === null) sync();
  });
  sync();
}

export function setupTheme() {
  const key = 'sitrepd:theme';
  const system = matchMedia('(prefers-color-scheme: dark)');
  const toggle = document.getElementById('theme-toggle')!;
  function labels() {
    toggle.title = document.documentElement.dataset.theme === 'dark'
      ? t('切换亮色模式', 'Switch to light mode') : t('切换暗夜模式', 'Switch to dark mode');
    toggle.setAttribute('aria-label', toggle.title);
  }
  function sync() {
    const saved = get(key);
    const dark = saved === 'dark' || (saved !== 'light' && system.matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!.content =
      getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
    toggle.replaceChildren(icon(dark ? 'sun' : 'moon'));
    labels();
    toggle.setAttribute('aria-pressed', String(dark));
  }
  toggle.onclick = () => {
    save(key, document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
    sync();
  };
  system.addEventListener('change', sync);
  window.addEventListener('storage', e => {
    if (e.key === key || e.key === null) sync();
  });
  sync();
  return labels;
}

type Identity = Pick<Summary, 'task_id' | 'started_at'>;

function cursor(task: Identity) {
  return 'sitrepd:seen:' + sha256Base64Url(task.task_id + '\0' + task.started_at);
}

function opaqueCursor(seq: number, event: string, time: string, instance: string) {
  return { seq, event: sha256Base64Url(event), time: sha256Base64Url(time), instance: sha256Base64Url(instance) };
}

function readCursor(task: Identity): ReturnType<typeof opaqueCursor> | undefined {
  try {
    const raw = get(cursor(task));
    // Earlier versions used a readable key. Honor existing marks without creating any new ones in that format.
    const entry = JSON.parse(raw ?? get(`sitrepd:seen:${task.started_at}:${task.task_id}`) ?? 'null');
    if (Number.isSafeInteger(entry?.seq) && entry.seq > 0)
      return raw === null ? opaqueCursor(entry.seq, entry.event_id, entry.received_at, entry.instance) : entry;
  } catch { /* Invalid local data must not hide a report. */ }
}

export function seen(task: Summary | Detail) {
  const entry = readCursor(task);
  if (!entry || entry.seq > task.version) return 0;
  // A restored backup can reuse the same task and sequence for a different report.
  if ('events' in task) {
    const event = task.events[entry.seq - 1];
    if (!event || sha256Base64Url(event.event_id) !== entry.event || sha256Base64Url(event.received_at) !== entry.time) return 0;
  } else if (task.version === entry.seq && sha256Base64Url(task.updated_at) !== entry.time) return 0;
  return entry.seq;
}

export function markRead(shown: Detail) {
  const current = readCursor(shown);
  if (current && current.instance === sha256Base64Url(shown.instance) &&
      (current.seq > shown.version || current.seq === shown.version && seen(shown))) return;
  const { seq, event_id, received_at } = shown.last_event;
  save(cursor(shown), JSON.stringify(opaqueCursor(seq, event_id, received_at, shown.instance)));
}

export function setupSidebar(beforeOpen: () => void) {
  const key = 'sitrepd:sidebar';
  const sidebar = document.getElementById('sidebar')!;
  const toggle = document.getElementById('sidebar-toggle')!;
  toggle.append(icon('sidebar'));
  const isMac = navigator.platform.startsWith('Mac');
  sidebar.querySelector('kbd')!.textContent = isMac ? '⌘ B' : 'Ctrl B';
  function labels() {
    toggle.title = t('切换项目与任务栏 (Ctrl / ⌘ B)', 'Toggle projects and tasks (Ctrl / ⌘ B)');
    toggle.setAttribute('aria-label', sidebar.inert ? t('展开项目与任务栏', 'Show projects and tasks') : t('收起项目与任务栏', 'Hide projects and tasks'));
  }
  function set(collapsed: boolean) {
    if (!collapsed) beforeOpen();
    sidebar.inert = collapsed;
    toggle.setAttribute('aria-expanded', String(!collapsed));
    labels();
  }
  set(get(key) !== 'expanded');
  toggle.onclick = () => {
    const collapse = !sidebar.inert;
    set(collapse);
    save(key, collapse ? 'collapsed' : 'expanded');
  };
  window.addEventListener('storage', event => {
    if (event.key === key || !event.key) set(get(key) !== 'expanded');
  });
  document.addEventListener('keydown', event => {
    if (document.querySelector('dialog[open]') || event.isComposing || event.defaultPrevented) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'b') {
      event.preventDefault();
      if (!event.repeat) {
        toggle.click();
        (sidebar.inert ? toggle : document.getElementById('query')!).focus();
      }
    }
  });
  return labels;
}

export function modules() {
  const rest = registry.map(entry => ({ ...entry }));
  const ordered: typeof rest = [];
  try {
    for (const { id, visible } of JSON.parse(get(settingsKey) ?? '[]')) {
      const index = rest.findIndex(entry => entry.id === id);
      if (index !== -1 && typeof visible === 'boolean') {
        ordered.push({ ...rest.splice(index, 1)[0], visible });
      }
    }
  } catch { return registry.map(entry => ({ ...entry })); }
  return [...ordered, ...rest];
}

export function setupPreferences(update: () => void) {
  const dialog = document.querySelector('dialog')!;
  const settings = document.getElementById('settings')!;
  const close = document.getElementById('close')!;
  const language = document.getElementById('lang-toggle')!;
  settings.prepend(icon('options'));
  close.append(icon('close'));
  let draft = modules();

  function render() {
    document.getElementById('preferences')!.replaceChildren(...draft.map((mod, i) => {
      const title = mod.title();
      const input = el('input');
      input.type = 'checkbox';
      input.checked = mod.visible;
      input.onchange = () => { mod.visible = input.checked; };
      function arrow(direction: 'up' | 'down') {
        const target = i + (direction === 'up' ? -1 : 1);
        const name = direction === 'up' ? t('上移' + title, `Move ${title} up`) : t('下移' + title, `Move ${title} down`);
        const move = button('move', name, () => {
          [draft[i], draft[target]] = [draft[target], draft[i]];
          render();
        }, icon(direction));
        move.disabled = !draft[target];
        return move;
      }
      return el('div', 'line preference', el('label', 'line', input, title), arrow('up'), arrow('down'));
    }));
  }
  settings.onclick = () => {
    draft = modules();
    render();
    // Outside the modal the dock is inert. Keep the same language control reachable.
    close.before(language);
    dialog.showModal();
  };
  dialog.addEventListener('close', () => {
    if (!dialog.open) document.getElementById('theme-toggle')!.before(language);
  });
  close.onclick = () => dialog.close();
  document.getElementById('reset')!.onclick = () => {
    draft = registry.map(entry => ({ ...entry }));
    render();
  };
  document.getElementById('apply')!.onclick = () => {
    save(settingsKey, JSON.stringify(draft.map(({ id, visible }) => ({ id, visible }))));
    dialog.close();
    update();
  };
  return () => { if (dialog.open) render(); };
}
