import { bindShell, t } from './i18n.js';
import { NODE_KINDS, type NodeKind } from './projection.js';
import { registry } from './registry.js';
import { sha256Base64Url } from './sidebar.js';
import { button, el, icon, type Detail, type Summary } from './ui.js';

const fallback = new Map<string, string | null>();
const settingsKey = 'sitrepd:modules';
function clearFallback(key: string) {
  if (fallback.delete(key) && !fallback.size) document.getElementById('storage')!.hidden = true;
}
function get(key: string, refresh = false, unavailable: string | null = null) {
  if (!refresh && fallback.has(key)) return fallback.get(key) ?? null;
  try {
    const value = localStorage.getItem(key);
    if (refresh) clearFallback(key);
    return value;
  } catch { return fallback.has(key) ? fallback.get(key) ?? null : unavailable; }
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

function remove(key: string) {
  try {
    localStorage.removeItem(key);
    clearFallback(key);
  } catch {
    // A failed delete must mask the old value even if reads still succeed.
    fallback.set(key, null);
    document.getElementById('storage')!.hidden = false;
  }
}

const canvasKey = 'sitrepd:canvas-settings';
const expandedKey = 'sitrepd:project-expanded';
const historyKey = 'sitrepd:last-history-view';
const expansionLimit = 32;
type HistoryMode = 'compact' | 'full';
export type CanvasSettings = {
  v: 2;
  projectExpansion: 'latest' | 'none' | 'remember';
  densityControl: 'global' | 'per-task';
  entryCamera: 'latest' | 'fit';
  defaultHistoryView: HistoryMode | 'remember';
  minimapMode: 'auto' | 'always' | 'hidden';
  showReminders: boolean;
};
const defaults: CanvasSettings = {
  v: 2, projectExpansion: 'latest', densityControl: 'global', entryCamera: 'latest',
  defaultHistoryView: 'compact', minimapMode: 'auto', showReminders: true,
};

export function parseCanvasSettings(raw: string | null): CanvasSettings {
  try {
    let value = JSON.parse(raw ?? 'null');
    if (value?.v === 1 && Object.keys(value).every(key =>
      ['v', 'projectExpansion', 'densityControl', 'entryCamera'].includes(key))) {
      value = { ...defaults, ...value, v: 2 };
    }
    if (value?.v === 2 && Object.keys(value).length === 7 &&
        ['latest', 'none', 'remember'].includes(value.projectExpansion) &&
        ['global', 'per-task'].includes(value.densityControl) &&
        ['latest', 'fit'].includes(value.entryCamera) &&
        ['compact', 'full', 'remember'].includes(value.defaultHistoryView) &&
        ['auto', 'always', 'hidden'].includes(value.minimapMode) &&
        typeof value.showReminders === 'boolean') return value;
  } catch { /* Malformed preferences use the defaults. */ }
  return { ...defaults };
}

export function parseHistoryView(raw: string | null): HistoryMode {
  try {
    const value = JSON.parse(raw ?? 'null');
    if (value?.v === 1 && Object.keys(value).length === 2 &&
        (value.mode === 'compact' || value.mode === 'full')) return value.mode;
  } catch { /* Missing and invalid choices start compact. */ }
  return 'compact';
}

let committed: CanvasSettings | undefined;
export function canvasSettings() {
  return committed ??= parseCanvasSettings(get(canvasKey));
}

export function resolveInitialHistoryMode(): HistoryMode {
  const mode = canvasSettings().defaultHistoryView;
  return mode === 'remember' ? parseHistoryView(get(historyKey)) : mode;
}

export function recordHistoryChoice(mode: HistoryMode) {
  if (canvasSettings().defaultHistoryView === 'remember') save(historyKey, JSON.stringify({ v: 1, mode }));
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

type SettingsChange = {
  densityChanged: boolean;
  modulesChanged: boolean;
  resetAuxiliary: boolean;
  expansionChanged?: (project: string) => boolean;
};

export function setupCanvasSettings(update: (change: SettingsChange) => void) {
  let expanded = parseExpandedProjects(get(expandedKey));
  function apply(settings: CanvasSettings, modulesChanged: boolean, resetAuxiliary = false,
      expansionChanged?: SettingsChange['expansionChanged']) {
    const densityChanged = canvasSettings().densityControl !== settings.densityControl;
    committed = settings;
    update({ densityChanged, modulesChanged, resetAuxiliary, expansionChanged });
  }
  window.addEventListener('storage', event => {
    if (event.storageArea && event.storageArea !== localStorage) return;
    const changed = (key: string) => event.key === null || event.key === key;
    if (changed(historyKey)) get(historyKey, true);
    if (changed(settingsKey)) get(settingsKey, true);
    const previous = expanded;
    if (changed(expandedKey)) expanded = parseExpandedProjects(get(expandedKey, true));
    if (changed(canvasKey) || changed(expandedKey) || changed(settingsKey)) {
      apply(changed(canvasKey) ? parseCanvasSettings(get(canvasKey, true)) : canvasSettings(),
        changed(settingsKey), event.key === null, previous === expanded ? undefined : project => {
          const key = projectFingerprint(project);
          return JSON.stringify(previous.get(key)) !== JSON.stringify(expanded.get(key));
        });
    }
  });
  return {
    get settings() { return canvasSettings(); },
    commit(settings: CanvasSettings, modulesChanged: boolean, resetAuxiliary: boolean) {
      if (resetAuxiliary) {
        remove(expandedKey);
        remove(historyKey);
        expanded.clear();
      }
      save(canvasKey, JSON.stringify(settings));
      apply(settings, modulesChanged, resetAuxiliary);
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
      expanded = new Map([...projects].slice(-expansionLimit));
      save(expandedKey, JSON.stringify({ v: 1, projects: Object.fromEntries(expanded) }));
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

function validLegacyPin(value: unknown): value is string {
  return typeof value === 'string' && /^[pt]:[A-Za-z0-9_-]{43}$/.test(value);
}

export function validProjectPin(value: unknown): value is string {
  return typeof value === 'string' && /^p:[A-Za-z0-9_-]{43}$/.test(value);
}

function featuredTrees(raw: string | null): FeaturedTrees {
  try {
    const value = JSON.parse(raw ?? 'null');
    if (value?.v === 1 && Object.keys(value).length === 3 && 'maxTrees' in value && 'pins' in value &&
        validLimit(value.maxTrees)) {
      const { maxTrees, pins } = value;
      if (pins === null) return value;
      // Validate the original array before dropping any legacy task fingerprints.
      if (Array.isArray(pins) && pins.length <= MAX_PINS && pins.every(validLegacyPin) &&
          new Set(pins).size === pins.length) {
        const projects = pins.filter(validProjectPin);
        return { v: 1, maxTrees, pins: pins.length && !projects.length ? null : projects };
      }
    }
  } catch { /* Ignore malformed browser data. */ }
  return { v: 1, maxTrees: 5, pins: null };
}

export function setupFeaturedTrees(update: (value: FeaturedTrees) => void) {
  // Reread before edits in case a storage event is pending. Keep the last snapshot
  // only if access fails, so an actual removal still restores the defaults.
  let snapshot: string | null = null;
  function read(refresh = false) {
    const value = featuredTrees(get(featuredKey, refresh, snapshot));
    snapshot = JSON.stringify(value);
    return value;
  }
  function commit(value: FeaturedTrees) {
    snapshot = JSON.stringify(value);
    save(featuredKey, snapshot);
    update(value);
  }
  window.addEventListener('storage', event => {
    if (event.storageArea && event.storageArea !== localStorage) return;
    if (event.key === featuredKey || event.key === null) update(read(true));
  });
  update(read());
  return {
    read,
    commitFeatured({ maxTrees, restoreAuto }: { maxTrees?: number; restoreAuto: boolean }) {
      const latest = read();
      if (maxTrees !== undefined && validLimit(maxTrees)) latest.maxTrees = maxTrees;
      if (restoreAuto) latest.pins = null;
      commit(latest);
    },
    setLimit(maxTrees: number) {
      if (validLimit(maxTrees)) commit({ ...read(), maxTrees });
    },
    setPinned(fp: string, pinned: boolean) {
      const latest = read();
      const pins = latest.pins ?? [];
      if (!validProjectPin(fp) || pins.includes(fp) === pinned || (pinned && pins.length >= MAX_PINS)) {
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
    toggle.title = t('浏览或搜索项目和任务，选择精选项目 (Ctrl / ⌘ B)', 'Browse tasks, search or choose featured projects (Ctrl / ⌘ B)');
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

type Module = typeof registry[number];
const defaultModules = () => registry.map(entry => ({ ...entry }));

export function parseModules(raw: string | null): Module[] {
  const rest = defaultModules();
  const ordered: Module[] = [];
  try {
    const rows = JSON.parse(raw ?? '[]');
    if (!Array.isArray(rows)) return rest;
    for (const row of rows) {
      const index = rest.findIndex(entry => entry.id === row?.id);
      if (index === -1 || typeof row.visible !== 'boolean' || Object.keys(row).length !== 2) return defaultModules();
      ordered.push({ ...rest.splice(index, 1)[0], visible: row.visible });
    }
  } catch { return defaultModules(); }
  return [...ordered, ...rest];
}

export function modules() {
  return parseModules(get(settingsKey));
}

// Only fields changed since opening the dialog supersede another tab's edits.
export function mergeSettings(initial: CanvasSettings, draft: CanvasSettings, latest: CanvasSettings) {
  const result = { ...latest };
  function merge<K extends keyof CanvasSettings>(key: K) {
    if (draft[key] !== initial[key]) result[key] = draft[key];
  }
  for (const key of Object.keys(defaults) as (keyof CanvasSettings)[]) merge(key);
  return result;
}

export function mergeModules(initial: Module[], draft: Module[], latest: Module[]) {
  const reordered = draft.some(({ id }, i) => id !== initial[i].id);
  const visibility = new Map(latest.map(mod => [mod.id, mod.visible]));
  for (const { id, visible } of draft) {
    if (visible !== initial.find(mod => mod.id === id)!.visible) visibility.set(id, visible);
  }
  return (reordered ? draft : latest).map(mod => ({ ...mod, visible: visibility.get(mod.id)! }));
}

export function setupPreferences(canvas: ReturnType<typeof setupCanvasSettings>,
    featured: ReturnType<typeof setupFeaturedTrees>, beforeOpen: () => void,
    describe: (selection: FeaturedTrees) => string) {
  const dialog = document.querySelector<HTMLDialogElement>('#settings-dialog')!;
  const settings = document.getElementById('settings')!;
  const close = document.getElementById('close')!;
  const language = document.getElementById('lang-toggle')!;
  const body = document.getElementById('settings-body')!;
  const select = (name: string) => document.querySelector<HTMLSelectElement>('#setting-' + name)!;
  const selects = {
    projectExpansion: select('project-expansion'), entryCamera: select('entry-camera'),
    defaultHistoryView: select('history-view'), densityControl: select('density-control'),
    minimapMode: select('minimap-mode'),
  };
  const reminders = document.querySelector<HTMLInputElement>('#setting-show-reminders')!;
  const limit = select('featured-limit');
  const automatic = document.querySelector<HTMLButtonElement>('#setting-featured-auto')!;
  const status = document.getElementById('setting-featured-status')!;
  const list = document.getElementById('preferences')!;
  for (let n = 1; n <= MAX_TREES; n++) limit.add(new Option(String(n)));
  settings.prepend(icon('options'));
  close.append(icon('close'));

  function read() {
    return { canvas: parseCanvasSettings(get(canvasKey)), featured: featured.read(), modules: modules() };
  }
  let initial: ReturnType<typeof read>;
  let draft: ReturnType<typeof read>;
  let limitEdited = false;
  let restoreRequested = false;
  let resetAuxiliary = false;

  function selection() {
    automatic.disabled = draft.featured.pins === null;
    status.textContent = describe(draft.featured);
  }
  function syncFeatured() {
    if (!dialog.open) return;
    const latest = featured.read();
    draft.featured.pins = resetAuxiliary || restoreRequested ? null : latest.pins;
    if (!resetAuxiliary && !limitEdited) {
      draft.featured.maxTrees = latest.maxTrees;
      limit.value = String(latest.maxTrees);
    }
    selection();
  }
  limit.onchange = () => {
    limitEdited = true;
    draft.featured.maxTrees = Number(limit.value);
    selection();
  };
  automatic.onclick = () => {
    restoreRequested = true;
    draft.featured.pins = null;
    selection();
  };

  function labels() {
    if (!dialog.open) return;
    const scroll = body.scrollTop;
    selection();
    draft.modules.forEach((mod, i) => {
      const title = mod.title();
      const row = list.children[i];
      row.querySelector('span')!.textContent = title;
      const [up, down] = row.querySelectorAll('button');
      up.setAttribute('aria-label', t('上移' + title, `Move ${title} up`));
      down.setAttribute('aria-label', t('下移' + title, `Move ${title} down`));
    });
    body.scrollTop = scroll;
  }

  function renderModules() {
    const rows = draft.modules;
    list.replaceChildren(...rows.map((mod, i) => {
      const input = el('input');
      input.type = 'checkbox';
      input.checked = mod.visible;
      input.onchange = () => { mod.visible = input.checked; };
      function arrow(direction: 'up' | 'down') {
        const target = i + (direction === 'up' ? -1 : 1);
        const move = button('move', '', () => {
          [rows[i], rows[target]] = [rows[target], rows[i]];
          renderModules();
          const buttons = list.children[target].querySelectorAll('button');
          const next = buttons[direction === 'up' ? 0 : 1];
          (next.disabled ? buttons[direction === 'up' ? 1 : 0] : next).focus({ preventScroll: true });
        }, icon(direction));
        move.disabled = !rows[target];
        return move;
      }
      return el('div', 'line preference', el('label', 'line', input, el('span')), arrow('up'), arrow('down'));
    }));
    labels();
  }

  function render() {
    for (const key of Object.keys(selects) as (keyof typeof selects)[]) {
      const control = selects[key];
      control.value = draft.canvas[key];
      control.onchange = () => { Object.assign(draft.canvas, { [key]: control.value }); };
    }
    reminders.checked = draft.canvas.showReminders;
    reminders.onchange = () => { draft.canvas.showReminders = reminders.checked; };
    limit.value = String(draft.featured.maxTrees);
    renderModules();
  }

  function discard() {
    if (dialog.open) {
      dialog.close();
      document.getElementById('theme-toggle')!.before(language);
      list.replaceChildren();
    }
    status.textContent = '';
    limit.value = '';
    automatic.disabled = true;
    limitEdited = false;
    restoreRequested = false;
    resetAuxiliary = false;
  }
  settings.onclick = () => {
    if (document.body.classList.contains('locked')) return;
    beforeOpen();
    initial = read();
    draft = { canvas: { ...initial.canvas }, featured: { ...initial.featured }, modules: initial.modules.map(m => ({ ...m })) };
    close.before(language);
    dialog.showModal();
    render();
    body.scrollTop = 0;
  };
  dialog.oncancel = event => { event.preventDefault(); discard(); };
  close.onclick = discard;
  document.getElementById('cancel')!.onclick = discard;
  document.getElementById('reset')!.onclick = () => {
    resetAuxiliary = true;
    limitEdited = false;
    restoreRequested = false;
    draft = { canvas: { ...defaults }, featured: featuredTrees(null), modules: defaultModules() };
    render();
  };
  document.getElementById('apply')!.onclick = () => {
    if (!dialog.open) return;
    const latest = read();
    const reset = resetAuxiliary;
    const next = reset ? draft.canvas : mergeSettings(initial.canvas, draft.canvas, latest.canvas);
    const rows = reset ? draft.modules : mergeModules(initial.modules, draft.modules, latest.modules);
    const modulesChanged = reset || draft.modules.some(({ id, visible }, i) =>
      id !== initial.modules[i].id || visible !== initial.modules[i].visible);
    const maxTrees = reset || limitEdited ? draft.featured.maxTrees : undefined;
    const restoreAuto = reset || restoreRequested;
    discard();
    if (maxTrees !== undefined || restoreAuto) featured.commitFeatured({ maxTrees, restoreAuto });
    if (modulesChanged) save(settingsKey, JSON.stringify(rows.map(({ id, visible }) => ({ id, visible }))));
    if (modulesChanged || maxTrees !== undefined || restoreAuto || JSON.stringify(initial.canvas) !== JSON.stringify(draft.canvas))
      canvas.commit(parseCanvasSettings(JSON.stringify(next)), modulesChanged, reset);
  };
  discard();
  return { labels, discard, syncFeatured };
}
