import { archive, reviewCard } from './archive.js';
import type { DecisionReviews, ReviewMap } from './decision-reviews.js';
import { Camera, type View } from './camera.js';
import { createReplayPlan, curve, layoutTree, type Box } from './layout.js';
import { Minimap } from './minimap.js';
import { canvasSettings, recordHistoryChoice, resolveInitialHistoryMode, seen, type CanvasSettings } from './preferences.js';
import type { Reminders } from './reminders.js';
import { composeProject, defaultExpandedTaskId, headerBox, layoutProject, projectEdge, projectTile } from './project.js';
import { edge, frame, tile, tone, topicLabel } from './tiles.js';
import { setupTopicRail } from './topic-rail.js';
import { capsuleId, NODE_KINDS, nodeKind, projectTree, type Capsule, type NodeKind, type ProjectedTree } from './projection.js';
import { t } from './i18n.js';
import { buildTree, parallel } from './tree.js';
import { button, el, type Detail, type Summary } from './ui.js';

const narrow = matchMedia('(max-width: 560px)');
const byId = (id: string) => document.getElementById(id)!;

// Remember members as well as stable IDs. A late dispatch can split an
// expanded run into two groups, even while the view is temporarily Full.
class HistoryView {
  expandedCapsuleIds = new Set<string>();
  expandedMemberIds = new Set<string>();
  // Store only adjacent pairs observed inside an expanded capsule. Each
  // member has at most one successor because grouping requires seq + 1.
  private nextMember = new Map<string, string>();
  constructor(public compactMode: 'compact' | 'full') {}

  expand(capsule: Capsule) {
    this.expandedCapsuleIds.add(capsule.id);
    let previousId: string | undefined;
    for (const { event } of capsule.members) {
      const id = event.event_id;
      this.expandedMemberIds.add(id);
      if (previousId) this.nextMember.set(previousId, id);
      previousId = id;
    }
  }

  collapse(capsule: Capsule, projection: ProjectedTree) {
    const forget = (id: string) => {
      const next = this.nextMember.get(id);
      this.expandedMemberIds.delete(id);
      this.expandedCapsuleIds.delete(capsuleId(id));
      this.nextMember.delete(id);
      return next;
    };
    let next: string | undefined;
    for (const node of capsule.members) next = forget(node.event.event_id);
    // Follow only previous group links. An absent state means a rewound
    // tail. A newly visible dispatch between fragments must also lose its
    // old membership, but another group or a masked member stays independent.
    while (next) {
      const state = projection.states.get(next);
      if (state !== undefined && (state !== 'visible' || projection.membership.has(next))) break;
      next = forget(next);
    }
  }

  remember(projection?: ProjectedTree) {
    if (!projection) return;
    for (const capsule of projection.capsules.values()) {
      if (capsule.expanded) this.expand(capsule);
    }
  }
}

class ExecutionView {
  tree = buildTree([]);
  scene = layoutTree(this.tree);
  projection?: ProjectedTree;
  folded = new Set<string>();
  foldAnchor?: string;
  read = 0;
  year = false;
  events: Detail['events'] = [];
  detail?: Detail;

  constructor(public live = new HistoryView(resolveInitialHistoryMode())) {}

  update(detail: Detail | undefined, read: number) {
    if (this.detail === detail && this.read === read) return;
    this.detail = detail;
    this.read = read;
    this.events = detail?.events ?? [];
    this.tree = buildTree(this.events, read);
    const first = new Date(this.events[0]?.received_at).getFullYear();
    this.year = this.events.some(e => new Date(e.received_at).getFullYear() !== first);
  }

  unfold() {
    this.folded.clear();
    this.foldAnchor = undefined;
  }
}

export type ProjectActions = {
  slots: ReadonlyMap<string, { detail?: Detail; error?: boolean }>;
  densityControl: CanvasSettings['densityControl'];
  entryCamera: CanvasSettings['entryCamera'];
  remoteExpansion?: boolean;
  open(id: string): void;
  toggle(id: string): void;
  replay(id: string, seq: number): void;
};

type ProjectView = ProjectActions & {
  tasks: Summary[];
  preview(id: string): void;
  views: Map<string, ExecutionView>;
  skeleton?: ReturnType<typeof layoutProject>;
  layout: ReturnType<typeof composeProject>;
  headers: Map<string, HTMLElement>;
  focus?: string;
  latest?: Box;
};

function slotItemKey(taskId: string | undefined, itemId: string) {
  return taskId ? JSON.stringify([taskId, itemId]) : itemId;
}

function translate<T extends Box>(box: T, origin?: {x: number; y: number}) {
  return origin ? { ...box, x: box.x + origin.x, y: box.y + origin.y } : box;
}

export class TreeCanvas {
  private single = new ExecutionView();
  private visibleNodeKinds?: ReadonlySet<NodeKind>;
  private project?: ProjectView;
  private bounds = this.single.scene.bounds;
  private escapeArmed = false;
  private elements = new Map<string, HTMLElement>();
  private minimap: Minimap;
  private target: 'latest' | 'all' | 'manual' | number = 'latest';
  private inspector = byId('node-inspector');
  private followInspectedSlot = false;
  private camera: Camera;
  private refreshRail = setupTopicRail();

  constructor(private dismiss: () => void) {
    this.minimap = new Minimap((x, y, animate) => {
      this.closeInspector();
      this.camera.centerAt(x, y, animate);
    });
    this.camera = new Camera(() => {
      this.followInspectedSlot = false;
      if (this.replay) this.replay.follow = false;
      this.escapeArmed = false;
      if (this.target !== 'manual') {
        this.target = 'manual';
        byId('subtopics').querySelector('[aria-pressed=true]')?.setAttribute('aria-pressed', 'false');
      }
    },
      () => { dismiss(); this.closeInspector(); }, () => this.fitTree(), view => {
        this.minimap.update(view);
        this.syncProjectHeaders(view);
        if (this.replay && !this.presenting) this.patchReplay();
      });
    byId('fit').onclick = () => this.fitTree();
    for (const option of byId('view-mode').querySelectorAll('button')) {
      option.onclick = () => {
        const view = this.replay?.view ?? this.single.live;
        const mode = option.dataset.mode === 'condensed' ? 'compact' : 'full';
        if (this.project) return this.density(mode);
        if (view.compactMode === mode) return;
        this.dismiss();
        view.compactMode = mode;
        if (this.replay) {
          this.showReplayCursor(this.replay.cursor);
          if (!this.inspector.hidden) this.center(false);
          return;
        }
        recordHistoryChoice(mode);
        if (mode === 'full') this.single.unfold();
        if (this.target === 'manual' && this.inspector.hidden) this.target = 'latest';
        this.draw();
        this.center(true);
      };
    }
    document.addEventListener('keydown', e => {
      if (this.inspector.hidden || e.isComposing || e.defaultPrevented || e.altKey || e.metaKey || e.ctrlKey ||
          e.shiftKey || document.querySelector('dialog[open]') ||
          (e.target as Element).closest('input,textarea,select,[contenteditable],#node-filter')) return;
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
      e.preventDefault();
      const { taskId, eventId } = this.inspector.dataset;
      const view = this.execution(taskId);
      const current = view.tree.nodes.get(eventId!)!;
      const next = e.key === 'ArrowUp' || e.key === 'ArrowDown'
        ? parallel(current, e.key === 'ArrowUp' ? -1 : 1)?.event
        : view.events[current.event.seq - 1 + (e.key === 'ArrowRight' ? 1 : -1)];
      if (next) this.inspect(next.event_id, taskId);
    });
    const redraw = () => {
      if (this.replay) {
        this.showReplayCursor(this.replay.cursor);
        if (!this.inspector.hidden || this.target !== 'manual') this.center(false);
        return;
      }
      this.draw();
      this.center(false);
    };
    window.addEventListener('resize', redraw);
    narrow.addEventListener('change', redraw);
    // The minimap can disappear after a resize or dock toggle. Reclaim
    // its screen area even when the camera itself has stopped moving.
    const overlays = new ResizeObserver(() => this.syncProjectHeaders(this.camera.current));
    overlays.observe(byId('minimap'));
    overlays.observe(this.inspector);
  }

  private replay?: {
    live: ExecutionView;
    cursor: number;
    follow: boolean;
    narrow: boolean;
    plan: ReturnType<typeof createReplayPlan>;
    yearChange: number;
    pause: () => void;
    reproject: () => void;
    view: HistoryView;
    head?: string;
    followTarget?: string;
    cards: Map<string, string>;
    links: Map<string, { element: SVGPathElement; stamp: string }>;
    frames: Map<number, { element: HTMLElement; stamp: string }>;
  };
  private presenting = false;
  get selectedStage() {
    if (typeof this.target === 'number' && !this.replay && !this.project)
      return this.single.tree.segments[this.target]?.roots[0].event.seq;
  }

  startReplay?: (cursor: number) => void;
  reminders?: Reminders;
  reviews?: DecisionReviews;
  resetKinds?: () => void;
  showCategory?: (kind: NodeKind) => void;

  setMinimapMode(mode: CanvasSettings['minimapMode'], clearOverride = false) {
    this.minimap.setMode(mode, clearOverride);
  }

  beginReplay(events: Detail['events'], read: number, cursor: number, pause: () => void, reproject: () => void) {
    this.endReplay();
    this.closeInspector();
    this.camera.stop();
    const live = this.single;
    const view = new HistoryView('full');
    this.single = new ExecutionView(view);
    this.single.events = events;
    this.single.read = read;
    const firstYear = new Date(events[0].received_at).getFullYear();
    this.replay = {
      live, cursor, follow: true, narrow: narrow.matches, pause, reproject,
      yearChange: events.find(e => new Date(e.received_at).getFullYear() !== firstYear)?.seq ?? Infinity,
      plan: createReplayPlan(events, read, narrow.matches), view,
      cards: new Map(), links: new Map(), frames: new Map(),
    };
    this.target = 'manual';
    this.escapeArmed = false;
    this.elements.clear();
    this.minimap.clear();
    for (const id of ['tiles', 'links', 'frames', 'subtopics']) byId(id).replaceChildren();
    byId('view-mode').hidden = false;
    this.showReplayCursor(cursor, true);
  }

  showReplayCursor(cursor: number, entering = false) {
    const replay = this.replay!;
    const inspected = this.inspector.dataset.eventId;
    if (inspected && this.single.tree.nodes.get(inspected)!.event.seq > cursor) {
      this.camera.stop();
      this.closeInspector();
    }
    if (replay.narrow !== narrow.matches) {
      replay.narrow = narrow.matches;
      replay.plan = createReplayPlan(this.single.events, this.single.read, replay.narrow);
    }
    byId('canvas-stage').dataset.layout = replay.narrow ? 'compact' : 'desktop';
    replay.cursor = cursor;
    this.single.year = cursor >= replay.yearChange;
    this.modeButtons(replay.view);
    const { tree, scene, projection } = replay.plan.at(cursor, this.options(replay.view));
    this.single.projection = projection;
    replay.view.remember(projection);
    replay.head = projection ? projection.bySeq[cursor]?.id : this.single.events[cursor - 1].event_id;
    replay.followTarget = replay.head ?? projection?.latest?.id;
    this.hiddenLabel();
    // A replacement plan owns new segment objects. Within a plan, legacy
    // decision links stay in the same segment and labels never change.
    if (this.single.tree !== tree) byId('subtopics').replaceChildren();
    this.single.tree = tree;
    this.single.scene = scene;
    this.sizeEdges(scene.bounds);
    this.updateTopics();
    this.minimap.replay(scene);
    if (this.inspector.dataset.eventId) this.renderInspector(this.inspector.dataset.eventId, this.inspector.scrollTop);
    const head = replay.followTarget && scene.tiles.get(replay.followTarget);
    this.presenting = true;
    if (head && entering) this.camera.fit(head, this.viewport(), 1.1, false);
    else if (head && replay.follow) this.camera.ensureVisible(head, this.viewport());
    this.presenting = false;
    this.patchReplay();
  }

  followReplay(center = false) {
    if (!this.replay) return;
    this.replay.follow = true;
    byId('subtopics').querySelector('[aria-pressed=true]')?.setAttribute('aria-pressed', 'false');
    this.target = 'manual';
    this.closeInspector();
    const id = this.replay.followTarget;
    const box = id && this.single.scene.tiles.get(id);
    if (box) this.camera.ensureVisible(box, this.viewport(), center);
  }

  endReplay() {
    if (!this.replay) return;
    this.camera.stop();
    this.single = this.replay.live;
    this.replay = undefined;
    this.closeInspector();
    this.elements.clear();
    this.target = 'latest';
    this.escapeArmed = false;
    this.bounds = this.single.scene.bounds;
    this.minimap.clear();
    this.camera.flyTo(0, 0, 1, false);
    for (const id of ['tiles', 'links', 'frames', 'subtopics']) byId(id).replaceChildren();
  }

  private patchReplay() {
    const replay = this.replay!;
    const { tiles, frames, edges } = this.single.scene;
    const head = replay.head;
    const selected = this.inspector.dataset.eventId;
    const focused = document.activeElement?.closest<HTMLElement>('.node, .cluster');
    const focus = focused?.dataset.eventId ?? focused?.dataset.capsuleId;
    const view = this.camera.visibleArea(240);
    const cull = this.single.events.length > 200;
    const outside = (x: number, y: number, right: number, bottom: number) => cull &&
      (right < view.x || x > view.x + view.width || bottom < view.y || y > view.y + view.height);
    const visible = (box: Box) => !outside(box.x, box.y, box.x + box.width, box.y + box.height);
    const keep = new Set<string>();
    const language = document.documentElement.lang;
    for (const [id, box] of tiles) {
      if (id !== head && id !== selected && id !== focus && !visible(box)) continue;
      keep.add(id);
      const { node } = box;
      const cluster = this.single.projection?.membership.get(node.event.event_id);
      const stamp = [language, this.single.year, box.x, box.y, box.width, node.parent?.event.seq, node.closure?.seq,
        cluster?.id, cluster?.count, cluster?.unread, cluster?.expanded,
        node.latest.seq, node.children.length, node.outcome].join('/');
      let card = this.elements.get(id);
      if (!card || replay.cards.get(id) !== stamp) {
        const next = tile(box, this.single.read, false, this.single.year, this.inspect, this.toggle, cluster, true);
        if (card) card.replaceWith(next);
        else byId('tiles').append(next);
        if (id === focus) next.querySelector('button')!.focus({ preventScroll: true });
        this.elements.set(id, card = next);
        replay.cards.set(id, stamp);
      }
      card.classList.toggle('selected', id === selected);
      card.classList.toggle('playhead', id === head);
    }
    for (const [id, card] of this.elements) {
      if (keep.has(id)) continue;
      card.remove();
      this.elements.delete(id);
      replay.cards.delete(id);
    }
    const links = new Set<string>();
    for (const link of edges) {
      const { from, to, kind, via } = link;
      if (outside(from.x, Math.min(from.y, to.y, via ?? Infinity), to.x + to.width,
          Math.max(from.y + from.height, to.y + to.height, via ?? -Infinity))) continue;
      const key = kind + '/' + from.id + '/' + to.id;
      links.add(key);
      const stamp = curve(link) + '/' + from.node.closure?.seq + '/' + to.node.outcome;
      const prev = replay.links.get(key);
      if (prev?.stamp === stamp) continue;
      const element = edge(link);
      if (prev) prev.element.replaceWith(element);
      else byId('links').append(element);
      replay.links.set(key, { element, stamp });
    }
    for (const [key, { element }] of replay.links) {
      if (links.has(key)) continue;
      element.remove();
      replay.links.delete(key);
    }
    const activeFrames = new Set<number>();
    for (const box of frames) {
      if (!visible(box)) continue;
      const key = box.segment.index;
      activeFrames.add(key);
      const stamp = [language, this.single.year, box.x, box.y, box.width, box.height, box.segment.end].join('/');
      const prev = replay.frames.get(key);
      if (prev?.stamp === stamp) continue;
      const element = frame(box, this.single.year);
      if (prev) prev.element.replaceWith(element);
      else byId('frames').append(element);
      replay.frames.set(key, { element, stamp });
    }
    for (const [key, { element }] of replay.frames) {
      if (activeFrames.has(key)) continue;
      element.remove();
      replay.frames.delete(key);
    }
  }

  private updateTopics() {
    const recovery = byId('no-matches');
    recovery.hidden = !this.single.events.length || !!this.single.scene.tiles.size;
    if (!recovery.hidden) {
      recovery.querySelector('p')!.textContent = this.visibleNodeKinds?.size === 0
        ? t('所有节点类型均已隐藏。', 'All node types are hidden.')
        : t('当前没有符合所选类型的节点。', 'No visible nodes match the selected node types.');
    }
    const strip = byId('subtopics');
    const frames = this.single.scene.frames;
    strip.hidden = !frames.length;
    // Bound the rail during long scrubs, keeping the newest stages reachable.
    const first = this.replay ? Math.max(0, frames.length - 64) : 0;
    let kept = 0;
    if (this.replay) {
      // Drop only expired leading stages as the bounded replay window slides.
      const start = frames[first]?.segment.index ?? Infinity;
      while (strip.firstElementChild && Number((strip.firstElementChild as HTMLElement).dataset.index) < start)
        strip.firstElementChild.remove();
      while (kept < strip.childElementCount && first + kept < frames.length &&
          Number((strip.children[kept] as HTMLElement).dataset.index) === frames[first + kept].segment.index) kept++;
    } else strip.replaceChildren();
    while (strip.childElementCount > kept) strip.lastElementChild!.remove();
    for (let i = first + kept; i < frames.length; i++) {
      const index = frames[i].segment.index;
      const label = topicLabel(frames[i].segment);
      const control = button('subtopic-go', label, () => {
        this.escapeArmed = false;
        this.dismiss();
        this.closeInspector();
        if (this.replay) this.replay.follow = false;
        this.target = index;
        this.center(true);
      }, label);
      control.title = label;
      control.dataset.subtopic = label;
      control.dataset.index = String(index);
      control.setAttribute('aria-pressed', String(this.target === index));
      strip.append(control);
    }
    this.refreshRail();
  }

  private execution(taskId?: string) {
    return taskId ? this.project!.views.get(taskId)! : this.single;
  }

  showProject(tasks: Summary[], actions: ProjectActions, preview: (id: string) => void) {
    const previous = this.project?.slots === actions.slots ? this.project : undefined;
    const entering = !previous && !!this.single.events.length;
    const views = previous?.views ?? new Map<string, ExecutionView>();
    const inspected = this.inspector.dataset.taskId;
    const inspectedTree = inspected && views.get(inspected)?.tree;
    let focus = previous?.focus;
    if (!previous) {
      this.closeInspector();
      this.camera.stop();
      this.single = new ExecutionView();
      this.target = actions.entryCamera === 'fit' ? 'all' : 'latest';
      this.escapeArmed = false;
      focus = defaultExpandedTaskId(tasks.filter(t => actions.slots.has(t.task_id)));
    }
    let collapsed: string | undefined;
    for (const id of views.keys()) {
      if (actions.slots.has(id)) continue;
      if (this.inspector.dataset.taskId === id) this.closeInspector();
      if (focus === id) focus = undefined;
      views.delete(id);
      collapsed = id;
    }
    let added = false;
    let loaded = false;
    for (const [id, { detail }] of actions.slots) {
      let view = views.get(id);
      if (!view && previous && !actions.remoteExpansion) {
        added = true;
        focus = id;
        this.closeInspector();
        this.target = 'latest';
      }
      if (!view || (view.detail && (!detail || detail.started_at !== view.detail.started_at ||
          detail.version < view.detail.version))) {
        if (this.inspector.dataset.taskId === id) this.closeInspector();
        const shared = actions.densityControl === 'global' ? new HistoryView(this.single.live.compactMode) : undefined;
        views.set(id, view = new ExecutionView(shared));
      }
      if (actions.densityControl === 'global' && previous?.densityControl === 'per-task') {
        view.live.compactMode = this.single.live.compactMode;
        if (view.live.compactMode === 'full') view.unfold();
      }
      if (focus === id && !view.detail && detail) loaded = true;
      view.update(detail, detail ? seen(detail) : 0);
    }
    if (!focus && views.size) focus = defaultExpandedTaskId(tasks.filter(t => views.has(t.task_id)));
    this.project = { ...actions, tasks, views, focus, preview, headers: new Map(),
      layout: previous?.layout ?? { bounds: this.bounds, slots: new Map() } };
    this.draw();
    const selected = this.inspector.dataset.eventId;
    if (selected && inspected && (views.get(inspected)?.tree !== inspectedTree ||
        this.inspector.lang !== document.documentElement.lang)) this.renderInspector(selected, this.inspector.scrollTop);
    // Follow a shifting slot only until the reader pans or zooms away.
    if (inspected && this.followInspectedSlot && !this.inspector.hidden &&
        previous?.layout.slots.get(inspected)?.origin.y !== this.project.layout.slots.get(inspected)?.origin.y) {
      this.center(!!collapsed);
      return;
    }
    if (collapsed && !added && this.inspector.hidden && !actions.remoteExpansion) {
      const owner = this.project.skeleton?.tiles.get(collapsed);
      if (owner) {
        this.target = 'manual';
        this.elements.get(collapsed)?.querySelector<HTMLButtonElement>('.project-expand')?.focus({ preventScroll: true });
        this.camera.ensureVisible(owner, this.viewport(), false, true);
        return;
      }
    }
    // In reduced motion wait for the first real target, avoiding two jumps
    // in quick succession from the placeholder to the latest report.
    if (this.camera.reducedMotion && focus && !views.get(focus)?.detail &&
        !actions.slots.get(focus)?.error && this.target === 'latest') return;
    if (this.target !== 'manual') this.center(entering || added || loaded, entering ? 1.2 : undefined);
  }

  show(task: Detail | undefined, read: number, reset = false) {
    const entering = !!this.project && !!task;
    if (this.project) {
      reset = true;
      this.project = undefined;
      this.camera.setCompositeFit();
      byId('project-slots').replaceChildren();
      byId('project-headers').replaceChildren();
    }
    if (reset) {
      this.single = new ExecutionView();
      this.escapeArmed = false;
      this.target = canvasSettings().entryCamera === 'fit' ? 'all' : 'latest';
      this.closeInspector();
    }
    const selected = this.inspector.dataset.eventId;
    const changed = this.single.events !== task?.events;
    this.single.update(task, read);
    this.draw();
    if (selected && changed) this.renderInspector(selected, this.inspector.scrollTop);
    if (reset && !this.bounds.width) this.camera.flyTo(0, 0, 1, false);
    this.center(entering, entering ? .78 : undefined);
  }

  relocalize() {
    if (this.replay) {
      this.hiddenLabel();
      byId('subtopics').replaceChildren();
      this.updateTopics();
      this.patchReplay();
      const id = this.inspector.dataset.eventId;
      if (id) this.renderInspector(id, this.inspector.scrollTop);
      return;
    }
    const id = this.inspector.dataset.eventId;
    this.draw();
    if (id) this.renderInspector(id, this.inspector.scrollTop);
  }

  private hiddenLabel() {
    const label = byId('replay-hidden');
    const { cursor, head } = this.replay!;
    label.hidden = !!head;
    label.textContent = head ? '' : '#' + cursor + t(' 已隐藏', ' hidden');
  }

  private options(view: HistoryView, taskId?: string) {
    return {
      ...view, visibleNodeKinds: this.visibleNodeKinds,
      focusedId: this.inspector.dataset.taskId === taskId ? this.inspector.dataset.eventId : undefined,
      spotlight: byId('canvas-stage').classList.contains('spotlight'), seen: this.execution(taskId).read,
    };
  }

  private density(mode: 'full' | 'compact', taskId?: string) {
    const project = this.project!;
    if (this.execution(taskId).live.compactMode === mode) return;
    this.dismiss();
    recordHistoryChoice(mode);
    if (!taskId) this.single.live.compactMode = mode;
    else project.focus = taskId;
    for (const [id, view] of project.views) {
      if (taskId && id !== taskId) continue;
      view.live.compactMode = mode;
      if (mode === 'full') view.unfold();
    }
    if (this.target === 'manual' && this.inspector.hidden) this.target = 'latest';
    this.draw();
    this.center(true);
  }

  get hasFullViewFolds() {
    const folded = (view: ExecutionView) => view.live.compactMode === 'full' && view.folded.size > 0;
    return this.project ? [...this.project.views.values()].some(folded) : !this.replay && folded(this.single);
  }

  setVisibleNodeKinds(visible: ReadonlySet<NodeKind>, reset = false) {
    // An absent mask keeps Full replay on its incremental path.
    this.visibleNodeKinds = visible.size === NODE_KINDS.length ? undefined : visible;
    if (this.project) {
      if (reset) for (const view of this.project.views.values()) view.unfold();
      this.draw();
      const selected = this.inspector.dataset.eventId;
      if (selected) this.renderInspector(selected, this.inspector.scrollTop);
      this.center(false);
      return;
    }
    if (!this.single.events.length) return;
    // A throttled scrub may already have advanced the raw cursor.
    if (this.replay) return this.replay.reproject();
    if (reset && this.hasFullViewFolds) this.single.unfold();
    const empty = !this.single.scene.tiles.size;
    this.camera.stop();
    this.draw();
    const id = this.inspector.dataset.eventId;
    if (id) this.renderInspector(id, this.inspector.scrollTop);
    if (empty && this.target !== 'manual') this.center(false);
    else this.resolveStage();
  }

  private modeButtons(view: HistoryView) {
    const mode = view.compactMode === 'compact' ? 'condensed' : 'full';
    for (const option of byId('view-mode').querySelectorAll('button')) {
      const pressed = String(option.dataset.mode === mode);
      if (option.getAttribute('aria-pressed') !== pressed) option.setAttribute('aria-pressed', pressed);
    }
  }

  private draw() {
    const stage = byId('canvas-stage');
    const compact = innerWidth <= 560;
    stage.dataset.level = this.project ? 'project' : 'task';
    stage.dataset.layout = compact ? 'compact' : 'desktop';
    const project = this.project;
    byId('spotlight').hidden = !!project && !project.views.size;
    const hidden = project ? !project.views.size : !this.single.events.length;
    byId('node-filter').hidden = hidden;
    byId('view-mode').hidden = hidden || project?.densityControl === 'per-task';
    this.modeButtons(this.single.live);
    this.elements.clear();
    const nodes = document.createDocumentFragment();
    const frames = document.createDocumentFragment();
    const links: SVGPathElement[] = [];
    if (project) {
      this.drawProject(project, compact, nodes, frames, links);
    } else {
      this.layout(this.single, compact);
      this.paintExecution(this.single, nodes, frames, links);
      this.minimap.draw(this.single.scene);
      this.sizeEdges(this.single.scene.bounds);
      this.updateTopics();
    }
    byId('links').replaceChildren(...links);
    byId('frames').replaceChildren(frames);
    byId('tiles').replaceChildren(nodes);
  }

  private layout(view: ExecutionView, compact: boolean, taskId?: string) {
    const anchor = view.foldAnchor ? view.scene.tiles.get(view.foldAnchor) : undefined;
    view.projection = projectTree(view.tree, { ...this.options(view.live, taskId), foldedBranchIds: view.folded });
    view.live.remember(view.projection);
    view.scene = layoutTree(view.projection, undefined, compact, anchor);
  }

  private paintExecution(view: ExecutionView, nodes: DocumentFragment, frames: DocumentFragment,
      links: SVGPathElement[], taskId?: string, origin?: {x: number; y: number}) {
    const selected = this.inspector.dataset;
    for (const box of view.scene.frames) {
      const area = frame(translate(box, origin), view.year);
      if (taskId) area.dataset.taskId = taskId;
      frames.append(area);
    }
    for (const link of view.scene.edges) {
      const path = edge(link);
      if (taskId && origin) {
        path.dataset.taskId = taskId;
        path.setAttribute('transform', `translate(${origin.x} ${origin.y})`);
      }
      links.push(path);
    }
    for (const [id, box] of view.scene.tiles) {
      const card = tile(translate(box, origin), view.read, view.folded.has(id), view.year,
        event => this.inspect(event, taskId), item => this.toggle(item, taskId),
        view.projection!.membership.get(box.node.event.event_id));
      if (taskId) card.dataset.taskId = taskId;
      card.classList.toggle('selected', id === selected.eventId && taskId === selected.taskId);
      this.elements.set(slotItemKey(taskId, id), card);
      nodes.append(card);
    }
  }

  private drawProject(project: ProjectView, compact: boolean, nodes: DocumentFragment,
      frames: DocumentFragment, links: SVGPathElement[]) {
    byId('no-matches').hidden = true;
    byId('subtopics').hidden = true;
    byId('subtopics').replaceChildren();
    const { tasks, open, toggle, preview, views, headers } = project;
    const map = project.skeleton = layoutProject(tasks, compact);
    const inputs = new Map<string, Box>();
    for (const [id, view] of views) {
      this.layout(view, compact, id);
      inputs.set(id, view.scene.bounds);
    }
    const { bounds, slots } = project.layout = composeProject(map, inputs, compact);
    this.sizeEdges(bounds);
    const viewport = this.viewport();
    this.camera.setCompositeFit(slots.size ? Math.min(viewport.width / bounds.width, viewport.height / bounds.height) : undefined);
    this.minimap.draw({ ...map, bounds }, slots, views);
    project.latest = map.latest;
    for (const box of map.tiles.values()) {
      const id = box.task.task_id;
      const card = projectTile(box, box.task.version - seen(box.task), open, preview, slots.has(id), toggle);
      this.elements.set(id, card);
      nodes.append(card);
    }
    for (const link of map.edges) links.push(projectEdge(link));
    const shells = document.createDocumentFragment();
    const bars = document.createDocumentFragment();
    headers.clear();
    for (const [id, slot] of slots) {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.classList.add('slot-link');
      path.dataset.taskId = id;
      path.setAttribute('d', slot.path);
      links.push(path);
      const view = views.get(id)!;
      const task = map.tiles.get(id)!.task;
      const { x, y, width, height, origin } = slot;
      const state = project.slots.get(id)?.error ? 'error' : !view.detail ? 'loading' :
        view.scene.tiles.size ? 'ready' : 'empty';
      const shell = el('section', 'project-slot');
      shell.dataset.taskId = id;
      shell.dataset.state = state;
      Object.assign(shell.style, { left: x + 'px', top: y + 'px', width: width + 'px', height: height + 'px' });
      const status = state === 'loading' ? t('读取中…', 'Loading…') :
        state === 'error' ? t('读取失败，重试中…', 'Read failed. Retrying…') : '';
      if (!view.scene.tiles.size) {
        const notice = el('p', '', status || t('没有符合所选类型的节点。', 'No matching nodes.'));
        notice.setAttribute('role', 'status');
        shell.append(notice);
        if (view.events.length) {
          const label = t('恢复全显', 'Reset All');
          shell.append(button('project-slot-action slot-reset primary', label, () => this.resetKinds!(), label));
        }
      }
      shells.append(shell);
      const header = this.slotHeader(project, task, view, status);
      headers.set(id, header);
      bars.append(header);
      this.paintExecution(view, nodes, frames, links, id, origin);
      if (id === project.focus) {
        const latest = view.projection?.latest;
        const box = latest && view.scene.tiles.get(latest.id);
        project.latest = box ? translate(box, origin) : slot;
      }
    }
    byId('project-slots').replaceChildren(shells);
    const container = byId('project-headers');
    const active = container.querySelector<HTMLButtonElement>('button:focus');
    const taskId = active?.closest<HTMLElement>('.project-slot-header')?.dataset.taskId;
    container.replaceChildren(bars);
    this.syncProjectHeaders(this.camera.current);
    if (!active || !taskId) return;
    const selector = active.dataset.mode ? `[data-mode="${active.dataset.mode}"]`
      : active.matches('.project-expand') ? '.project-expand' : '.project-open';
    const replacement = headers.get(taskId)?.querySelector<HTMLButtonElement>(selector)
      ?? byId('view-mode').querySelector<HTMLButtonElement>('[aria-pressed=true]');
    // Switching to Compact can put the shorter slot off screen until
    // center() moves the camera. Never steal focus back from a new owner.
    const restore = () => {
      if (!replacement?.isConnected || document.activeElement !== document.body || document.querySelector('dialog[open]')) return;
      if (replacement.closest('[hidden]') && byId('canvas-stage').dataset.moving) requestAnimationFrame(restore);
      else replacement.focus({ preventScroll: true });
    };
    queueMicrotask(restore);
  }

  private slotHeader(project: ProjectView, task: Summary, view: ExecutionView, status: string) {
    const id = task.task_id;
    const name = el('b', 'mono', id);
    name.title = id;
    const { stage_count: stages, version } = task;
    const badge = status || t(`${stages} 阶段 · ${version} 节点`,
      `${stages} stage${stages === 1 ? '' : 's'} · ${version} node${version === 1 ? '' : 's'}`);
    const header = el('div', 'line project-slot-header', el('i', 'dot ' + task.status), name,
      el('span', 'slot-goal', task.goal), el('span', 'muted slot-stats', badge));
    header.dataset.taskId = id;
    header.title = [id, task.goal, badge].join(' · ');
    if (project.densityControl === 'per-task') {
      const density = el('div', 'line slot-density');
      for (const mode of ['compact', 'full'] as const) {
        const label = mode === 'full' ? t('完整', 'Full') : t('精简', 'Compact');
        const control = button('project-slot-action', label, () => this.density(mode, id), label);
        control.title = mode === 'full' ? t('逐条显示此任务的进展', 'Show each update for this task')
          : t('合并此任务的常规进展', 'Group routine updates for this task');
        control.setAttribute('aria-pressed', String(view.live.compactMode === mode));
        control.dataset.mode = mode;
        density.append(control);
      }
      header.append(density);
    }
    const collapse = t('收起 ▴', 'Collapse ▴');
    const focus = t('专注打开 ↗', 'Focus ↗');
    header.append(button('project-slot-action project-expand', collapse + ' ' + id, () => project.toggle(id), collapse),
      button('project-slot-action project-open', focus + ' ' + id, () => project.open(id), focus));
    return header;
  }

  private syncProjectHeaders(view: View) {
    if (!this.project?.headers.size) return;
    const safe = { left: 8, right: innerWidth - 8, top: innerWidth < 760 ? 94 : 68,
      bottom: innerHeight - (innerWidth <= 1060 ? 100 : 72) };
    if (!this.inspector.hidden) {
      const rect = this.inspector.getBoundingClientRect();
      if (innerWidth <= 740) safe.bottom = Math.min(safe.bottom, rect.top - 8);
      else safe.right = Math.min(safe.right, rect.left - 8);
    }
    const minimap = byId('minimap').getBoundingClientRect();
    let previousBottom: number | undefined;
    for (const [id, header] of this.project.headers) {
      const slot = this.project.layout.slots.get(id)!;
      let box = headerBox(slot, view, safe, 38, previousBottom);
      if (box && minimap.width && box.y + box.height > minimap.top - 4 && box.x + box.width > minimap.left - 4) {
        const area = minimap.left - safe.left >= 184 ? { ...safe, right: minimap.left - 4 } :
          { ...safe, bottom: Math.min(safe.bottom, minimap.top - 4) };
        box = headerBox(slot, view, area, 38, previousBottom);
      }
      header.hidden = !box;
      if (!box) continue;
      previousBottom = box.y + box.height;
      header.style.width = box.width + 'px';
      header.style.transform = `translate3d(${Math.round(box.x)}px, ${Math.round(box.y)}px, 0)`;
    }
  }

  private sizeEdges(bounds: Box) {
    this.bounds = bounds;
    const svg = byId('canvas-edges');
    svg.style.left = bounds.x + 'px';
    svg.style.top = bounds.y + 'px';
    svg.setAttribute('width', String(bounds.width));
    svg.setAttribute('height', String(bounds.height));
    if (bounds.width && bounds.height) svg.setAttribute('viewBox', [bounds.x, bounds.y, bounds.width, bounds.height].join(' '));
    else svg.removeAttribute('viewBox');
  }

  private toggle = (id: string, taskId?: string) => {
    this.replay?.pause();
    this.camera.hold();
    const execution = this.execution(taskId);
    const projection = execution.projection;
    const capsule = projection?.capsules.get(id);
    if (projection && capsule) {
      const view = this.replay?.view ?? execution.live;
      if (capsule.expanded) view.collapse(capsule, projection);
      else view.expand(capsule);
    } else {
      if (this.replay || !execution.tree.nodes.has(id)) return;
      execution.foldAnchor = id;
      if (execution.folded.has(id)) execution.folded.delete(id);
      else execution.folded.add(id);
    }
    this.dismiss();
    this.closeInspector();
    if (this.replay) {
      this.replay.follow = false;
      this.showReplayCursor(this.replay.cursor);
    } else this.draw();
    const target = capsule && !capsule.expanded ? capsule.members[0].event.event_id : id;
    this.elements.get(slotItemKey(taskId, target))?.querySelector<HTMLButtonElement>('.cluster-toggle, .branch-toggle')?.focus({ preventScroll: true });
  };

  private viewport() {
    const viewport: Box = {
      x: innerWidth < 640 ? 8 : 44, y: innerWidth < 760 ? 110 : 82, width: 0, height: 0,
    };
    viewport.width = innerWidth - 2 * viewport.x;
    const bottom = this.replay ? byId('transport').getBoundingClientRect().top - 12 : innerHeight - 82;
    viewport.height = Math.max(70, bottom - viewport.y);
    return viewport;
  }

  private latestBox() {
    if (this.project) return this.project.latest;
    const item = this.single.projection?.latest;
    return item && this.single.scene.tiles.get(item.id);
  }

  // A filter can remove the selected stage. Retire its selection without
  // moving the camera, but keep the target while the whole scene is empty.
  private resolveStage() {
    if (typeof this.target !== 'number' || !this.bounds.width) return;
    const frame = this.single.scene.frames.find(f => f.segment.index === this.target);
    if (!frame) this.target = 'latest';
    return frame;
  }

  private center(animate: boolean, entryScale?: number) {
    const frame = this.resolveStage();
    for (const control of byId('subtopics').querySelectorAll('button')) {
      control.setAttribute('aria-pressed', String(Number(control.dataset.index) === this.target));
    }
    if (!this.bounds.width) return this.camera.stop();
    const viewport = this.viewport();
    if (!this.inspector.hidden) {
      const { eventId, taskId } = this.inspector.dataset;
      const selected = this.execution(taskId).scene.tiles.get(eventId!);
      if (!selected) return;
      const rect = this.inspector.getBoundingClientRect();
      if (innerWidth <= 740) viewport.height = Math.max(48, rect.top - viewport.y - 16);
      else viewport.width = rect.left - viewport.x - 24;
      if (taskId) {
        viewport.y += 42;
        viewport.height = Math.max(48, viewport.height - 42);
      }
      const origin = taskId ? this.project?.layout.slots.get(taskId)?.origin : undefined;
      this.camera.fit(translate(selected, origin), viewport, 1.56, animate);
    } else if (frame) {
      this.camera.fit(frame, viewport, 1.65, animate);
    } else if (this.target === 'latest') {
      const box = this.latestBox();
      if (box) this.camera.focusBox(box, viewport, animate, entryScale);
    } else if (this.target === 'all') {
      this.camera.fit(this.bounds, viewport, 1, animate, entryScale);
    }
  }

  escape(back: () => void) {
    if (this.closeInspector()) return;
    if (this.escapeArmed && !byId('project-back').hidden) return back();
    this.fitTree();
    this.escapeArmed = !byId('project-back').hidden;
  }

  fitTree() {
    if (this.replay) this.replay.follow = false;
    this.escapeArmed = false;
    this.dismiss();
    this.closeInspector();
    this.target = 'all';
    this.center(true);
  }

  closeInspector() {
    if (this.inspector.hidden) return false;
    this.reminders?.clear();
    const { taskId, eventId } = this.inspector.dataset;
    this.elements.get(slotItemKey(taskId, eventId!))?.classList.remove('selected');
    this.inspector.hidden = true;
    delete this.inspector.dataset.taskId;
    delete this.inspector.dataset.eventId;
    delete this.inspector.dataset.tone;
    this.inspector.replaceChildren();
    this.syncProjectHeaders(this.camera.current);
    return true;
  }

  inspect = (id: string, taskId?: string) => {
    // A pending drag can commit synchronously while pausing. Resolve the
    // inspection target only after that projection is current.
    this.replay?.pause();
    const execution = this.execution(taskId);
    const key = slotItemKey(taskId, id);
    const node = execution.tree.nodes.get(id);
    if (!node) return;
    this.escapeArmed = false;
    this.dismiss();
    this.closeInspector();
    if (this.replay) this.replay.follow = false;
    const capsule = execution.projection?.membership.get(id);
    if (capsule) (this.replay?.view ?? execution.live).expand(capsule);
    this.followInspectedSlot = !!taskId;
    if (taskId) this.inspector.dataset.taskId = taskId;
    this.renderInspector(id, 0);
    if (this.replay) {
      if (capsule && !capsule.expanded) this.showReplayCursor(this.replay.cursor);
      else this.patchReplay();
    } else if (!this.elements.has(key) && execution.projection?.states.get(id) !== 'masked') {
      for (let p = node.parent; p; p = p.parent) execution.folded.delete(p.event.event_id);
      this.draw();
    }
    const card = this.elements.get(key);
    card?.classList.add('selected');
    const control = card?.querySelector<HTMLButtonElement>('.node-open') ??
      this.inspector.querySelector<HTMLButtonElement>('.show-category');
    control?.focus({ preventScroll: true });
    this.target = 'manual';
    this.center(true);
  };

  get inspectedDecision() {
    const id = this.inspector.dataset.eventId;
    const event = !this.project && !this.replay && id ? this.single.tree.nodes.get(id)?.event : undefined;
    return event?.type === 'decision' ? event.seq : undefined;
  }

  paintReview(items: ReviewMap) {
    const seq = this.inspectedDecision;
    if (!seq) return;
    const scroll = this.inspector.scrollTop;
    this.inspector.querySelector('.decision-review')?.remove();
    const review = items.get(seq);
    if (review) {
      const anchor = this.inspector.querySelector('.description') ?? this.inspector.querySelector('.summary');
      anchor?.after(reviewCard(review));
    }
    this.inspector.scrollTop = scroll;
  }

  refreshInspector() {
    const id = this.inspector.dataset.eventId;
    if (this.replay || this.project || !id || this.single.tree.nodes.get(id)?.event.type !== 'problem') return;
    const buttons = () => this.inspector.querySelectorAll('button');
    const focused = [...buttons()].findIndex(button => button === document.activeElement);
    this.renderInspector(id, this.inspector.scrollTop);
    if (focused >= 0) buttons()[focused]?.focus({ preventScroll: true });
  }

  private renderInspector(id: string, scroll: number) {
    const taskId = this.inspector.dataset.taskId;
    const view = this.execution(taskId);
    const node = view.tree.nodes.get(id);
    if (!node) return this.closeInspector();
    const inspect = (eventId: string) => this.inspect(eventId, taskId);
    const showKind = view.projection?.states.get(id) === 'masked' ? () => {
      this.showCategory!(nodeKind(node));
      inspect(id);
    } : undefined;
    const start = taskId ? (seq: number) => this.project!.replay(taskId, seq) : this.startReplay;
    const live = !taskId && !this.replay;
    this.inspector.replaceChildren(archive(node, view.tree, inspect, () => this.closeInspector(),
      view.events, this.replay ? undefined : start, showKind,
      live && node.event.type === 'problem' && this.reminders?.enabled ? this.reminders.show(node.event.seq) : undefined,
      live && node.event.type === 'decision' ? this.reviews?.show().get(node.event.seq) : undefined));
    this.inspector.lang = document.documentElement.lang;
    this.inspector.dataset.eventId = id;
    this.inspector.dataset.tone = tone(node);
    this.inspector.hidden = false;
    this.inspector.scrollTop = scroll;
    this.syncProjectHeaders(this.camera.current);
  }
}
