import { archive, reviewCard } from './archive.js';
import type { DecisionReviews, ReviewMap } from './decision-reviews.js';
import { Camera, type View } from './camera.js';
import { createReplayPlan, curve, layoutTree, type Box } from './layout.js';
import { Minimap } from './minimap.js';
import { canvasSettings, recordHistoryChoice, resolveInitialHistoryMode, seen, type CanvasSettings } from './preferences.js';
import type { Reminders } from './reminders.js';
import { composeProject, defaultExpandedTaskId, handoffAnchors, headerBox, interpolateProject, layoutProject,
  projectEdge, projectMetrics, projectTile, projectTone, updateProjectEdge, type HandoffAnchors,
  type ProjectLayout, type ProjectReveal, type ProjectSlot } from './project.js';
import { edge, frame, tile, tone, topicLabel } from './tiles.js';
import { setupTopicRail } from './topic-rail.js';
import { capsuleId, NODE_KINDS, nodeKind, projectTree, type Capsule, type NodeKind, type ProjectedTree } from './projection.js';
import { t } from './i18n.js';
import { buildTree, parallel } from './tree.js';
import { button, el, icon, type Detail, type Summary } from './ui.js';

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
  scene: ReturnType<typeof layoutTree> = { tiles: new Map(), edges: [], frames: [], bounds: { x: 0, y: 0, width: 0, height: 0 } };
  projection?: ProjectedTree;
  folded = new Set<string>();
  foldAnchor?: { id: string; x: number; y: number };
  dirty = true;
  stamp?: string;
  body = this.scene.bounds;
  read = 0;
  year = false;
  events: Detail['events'] = [];
  detail?: Detail;

  constructor(public live = new HistoryView(resolveInitialHistoryMode())) {}

  update(detail: Detail | undefined, read: number) {
    if (this.detail === detail && this.read === read) return;
    this.dirty = true;
    this.detail = detail;
    this.read = read;
    this.events = detail?.events ?? [];
    this.tree = buildTree(this.events, read);
    const first = new Date(this.events[0]?.received_at).getFullYear();
    this.year = this.events.some(e => new Date(e.received_at).getFullYear() !== first);
  }

  unfold() {
    this.dirty = true;
    this.folded.clear();
    this.foldAnchor = undefined;
  }
}

export type ProjectChange =
  | { kind: 'entry' | 'poll' | 'remote' | 'settings' | 'redraw' }
  | { kind: 'toggle'; id: string; expanded: boolean }
  | { kind: 'detail'; id: string };

type PendingEntry = {
  mode: CanvasSettings['entryCamera'];
  focusId?: string;
  initialSlots: Set<string>;
};

export type ProjectActions = {
  slots: ReadonlyMap<string, { detail?: Detail; error?: boolean }>;
  densityControl: CanvasSettings['densityControl'];
  entryCamera: CanvasSettings['entryCamera'];
  change: ProjectChange;
  open(id: string): void;
  toggle(id: string): void;
  replay(id: string, seq: number): void;
};

type ProjectView = ProjectActions & {
  tasks: Summary[];
  preview(id: string): void;
  views: Map<string, ExecutionView>;
  layout: ProjectLayout;
  motion: ProjectMotion;
  pending?: PendingEntry;
  recovery?: string;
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

const svg = <K extends keyof SVGElementTagNameMap>(tag: K) =>
  document.createElementNS('http://www.w3.org/2000/svg', tag);

class TaskGroup {
  readonly tiles = el('div', 'task-tiles');
  readonly frames = el('div', 'task-frames');
  readonly edges = svg('g');
  private clip = svg('clipPath');
  private rect = svg('rect');
  scene?: ExecutionView['scene'];
  language?: string;
  status?: Summary['status'];
  anchors?: HandoffAnchors;

  constructor(id: string, serial: number) {
    this.edges.classList.add('task-edges');
    for (const layer of [this.frames, this.tiles, this.edges]) layer.dataset.taskId = id;
    this.clip.id = 'task-clip-' + serial;
    this.clip.setAttribute('clipPathUnits', 'userSpaceOnUse');
    this.clip.append(this.rect);
    byId('canvas-edges').querySelector('defs')!.append(this.clip);
    this.edges.setAttribute('clip-path', 'url(#' + this.clip.id + ')');
    byId('links').prepend(this.edges);
    byId('frames').append(this.frames);
    byId('tiles').append(this.tiles);
  }

  paint(slot: ProjectSlot, compact: boolean, opacity: number) {
    const { x, y } = slot.origin;
    const { pad, header } = projectMetrics(compact);
    const left = slot.x + pad / 2 - x, top = slot.y + header - y;
    const width = Math.max(0, slot.width - pad), height = Math.max(0, slot.height - header - pad / 2);
    for (const layer of [this.frames, this.tiles]) {
      layer.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      layer.style.clipPath = `xywh(${left}px ${top}px ${width}px ${height}px)`;
      layer.style.opacity = String(opacity);
    }
    this.edges.setAttribute('transform', `translate(${x} ${y})`);
    this.edges.style.opacity = String(opacity);
    this.rect.setAttribute('x', String(left));
    this.rect.setAttribute('y', String(top));
    this.rect.setAttribute('width', String(width));
    this.rect.setAttribute('height', String(height));
  }

  remove() {
    for (const layer of [this.tiles, this.frames, this.edges, this.clip]) layer.remove();
  }
}

// The network session can drop a slot before its last visible frame. Keep
// presentation ownership separate, and invalidate it synchronously on exit.
class ProjectMotion {
  readonly shells = new Map<string, HTMLElement>();
  readonly summaries = new WeakMap<HTMLElement, string>();
  readonly anchors = new Map<string, HandoffAnchors>();
  private groups = new Map<string, TaskGroup>();
  private handoffs = svg('g');
  private paths = new Map<string, SVGPathElement>();
  private reveal = new Map<string, ProjectReveal>();
  private serial = 0;
  private frame = 0;
  private commit?: () => void;
  pose?: ProjectLayout;

  constructor() {
    this.handoffs.classList.add('project-handoffs');
    byId('links').replaceChildren(this.handoffs);
    byId('tiles').replaceChildren();
    byId('frames').replaceChildren();
  }

  shell(id: string) {
    let shell = this.shells.get(id);
    if (!shell) {
      shell = el('article', 'project-node');
      shell.id = 'project-task-' + ++this.serial;
      shell.dataset.taskId = id;
      this.shells.set(id, shell);
      byId('project-slots').append(shell);
    }
    return shell;
  }

  group(id: string) {
    let group = this.groups.get(id);
    if (!group) this.groups.set(id, group = new TaskGroup(id, ++this.serial));
    return group;
  }

  removeGroup(id: string) {
    this.groups.get(id)?.remove();
    this.groups.delete(id);
    this.anchors.delete(id);
    this.reveal.delete(id);
  }

  get animating() { return !!this.commit; }

  private cancel() {
    cancelAnimationFrame(this.frame);
    this.commit = undefined;
    delete byId('canvas-stage').dataset.projectAnimating;
  }

  finish() { this.commit?.(); }

  dispose() {
    this.cancel();
    for (const id of this.groups.keys()) this.removeGroup(id);
    this.handoffs.remove();
    byId('project-slots').replaceChildren();
    byId('project-headers').replaceChildren();
  }

  present(target: ProjectLayout, compact: boolean, animate: boolean, camera: Camera,
      headers: () => void, done: () => void) {
    const from = this.pose ?? target;
    this.cancel();
    for (const [id, shell] of this.shells) {
      if (target.tiles.has(id)) continue;
      shell.remove();
      this.shells.delete(id);
      this.removeGroup(id);
    }
    const paths = new Map<string, SVGPathElement>();
    for (const edge of target.edges) {
      const key = edge.to.task.task_id;
      let path = this.paths.get(key);
      if (!path || path.dataset.from !== edge.from.task.task_id) {
        path?.remove();
        path = projectEdge(edge);
        this.handoffs.append(path);
      }
      path.classList.toggle('recovery', edge.recovery);
      path.classList.toggle('dead-end', ['failed', 'cancelled'].includes(edge.to.task.status));
      paths.set(key, path);
    }
    for (const [key, path] of this.paths) if (!paths.has(key)) path.remove();
    this.paths = paths;
    const initial = new Map(this.reveal);
    for (const [id, group] of this.groups) {
      const outgoing = !target.slots.has(id);
      group.tiles.inert = group.frames.inert = outgoing;
      const shell = this.shells.get(id)!;
      shell.toggleAttribute('data-collapsing', outgoing);
      if (!outgoing) shell.style.removeProperty('--summary');
    }
    const paint = (u: number) => {
      const pose = this.pose = interpolateProject(from, target, u);
      // A deep map can have thousands of downstream cards. Limit intermediate
      // DOM writes to the swept rows in view. Always commit the entire pose.
      const area = u < 1 && pose.tiles.size > 200 ? camera.visibleArea(240) : undefined;
      const outside = (a: Box, b: Box) => area &&
        (Math.max(a.y + a.height, b.y + b.height) < area.y || Math.min(a.y, b.y) > area.y + area.height);
      for (const [id, box] of pose.tiles) {
        const shell = this.shells.get(id)!;
        // Polls may add a card mid-animation. Position it before culling it.
        if (area && !this.groups.has(id) && outside(from.tiles.get(id) ?? box, target.tiles.get(id)!) && shell.style.top) continue;
        const { x, y, width, height } = box;
        Object.assign(shell.style, { left: x + 'px', top: y + 'px', width: width + 'px', height: height + 'px' });
        const slot = pose.slots.get(id);
        if (!slot) continue;
        const expanded = target.slots.has(id);
        const group = this.groups.get(id)!;
        const start = initial.get(id);
        // A loading shell may already be fully open when its first nodes arrive.
        const content = (1 - u) * (start?.content ?? 0) + (expanded && group.scene?.tiles.size ? u : 0);
        this.reveal.set(id, { shell: (1 - u) * (start?.shell ?? 0) + (expanded ? u : 0), content });
        if (!expanded) shell.style.setProperty('--summary', String(1 - content));
        group.paint(slot, compact, content);
      }
      for (const edge of pose.edges) {
        if (area) {
          const a = edge.from.task.task_id, b = edge.to.task.task_id;
          const start = from.tiles.get(a) ?? edge.from, end = from.tiles.get(b) ?? edge.to;
          if (Math.max(end.y + end.height, edge.to.y + edge.to.height) < area.y ||
              Math.min(start.y, edge.from.y) > area.y + area.height) continue;
        }
        updateProjectEdge(paths.get(edge.to.task.task_id)!, edge, pose, this.anchors, compact, this.reveal);
      }
      headers();
    };
    const commit = this.commit = () => {
      this.cancel();
      for (const id of this.groups.keys()) {
        if (target.slots.has(id)) continue;
        this.removeGroup(id);
        const shell = this.shells.get(id)!;
        shell.removeAttribute('data-collapsing');
        shell.style.removeProperty('--summary');
      }
      paint(1);
      done();
    };
    if (!animate) return commit();
    byId('canvas-stage').dataset.projectAnimating = 'true';
    paint(0);
    const start = performance.now();
    const advance = (time: number) => {
      if (this.commit !== commit) return;
      const t = Math.max(0, (time - start) / 260);
      if (t >= 1) return commit();
      paint(t * t * (3 - 2 * t));
      this.frame = requestAnimationFrame(advance);
    };
    this.frame = requestAnimationFrame(advance);
  }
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
  private headerArea?: ReturnType<TreeCanvas['measureHeaders']>;
  private camera: Camera;
  private refreshRail = setupTopicRail();

  constructor(private dismiss: () => void) {
    this.minimap = new Minimap((x, y, animate) => {
      this.closeInspector();
      this.camera.centerAt(x, y, animate);
    });
    this.camera = new Camera(() => {
      this.cancelProjectIntent();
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
        this.holdLayout();
        view.compactMode = mode;
        if (this.replay) {
          this.replay.follow = false;
          this.showReplayCursor(this.replay.cursor);
          return;
        }
        recordHistoryChoice(mode);
        if (mode === 'full') this.single.unfold();
        this.draw();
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
      this.headerArea = undefined;
      if (this.project) {
        this.draw();
        // A deliberate overview adapts to a new viewport size.
        if (this.target === 'all' && !this.project.pending && this.inspector.hidden) this.center(false);
        return;
      }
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
    const overlays = new ResizeObserver(() => {
      this.headerArea = undefined;
      this.syncProjectHeaders(this.camera.current);
    });
    matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', event => {
      if (event.matches) this.project?.motion.finish();
    });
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

  private cancelProjectIntent() {
    if (!this.project) return;
    this.project.pending = undefined;
    this.project.recovery = undefined;
  }

  private holdLayout() {
    // A stage is a selection as well as a camera destination.
    if (typeof this.target === 'number') this.camera.stop();
    else this.camera.hold();
  }

  showProject(tasks: Summary[], actions: ProjectActions, preview: (id: string) => void) {
    const { change, slots, densityControl } = actions;
    const previous = this.project;
    if (change.kind === 'entry' || !previous || previous.slots !== slots) {
      this.closeInspector();
      this.camera.stop();
      previous?.motion.dispose();
      this.elements.clear();
      this.minimap.clear();
      this.single = new ExecutionView();
      this.target = actions.entryCamera === 'fit' ? 'all' : 'latest';
      this.escapeArmed = false;
      const focus = defaultExpandedTaskId(tasks.filter(t => slots.has(t.task_id)));
      this.project = { ...actions, tasks, preview, views: new Map(), headers: new Map(), focus,
        pending: { mode: actions.entryCamera, focusId: focus, initialSlots: new Set(slots.keys()) },
        motion: new ProjectMotion(), layout: composeProject(layoutProject([]), new Map()) };
    }
    const project = this.project!;
    const { views, motion } = project;
    const switched = project.densityControl !== densityControl;
    const inspected = this.inspector.dataset.taskId;
    const inspectedTree = inspected && views.get(inspected)?.tree;
    if (change.kind === 'toggle' || change.kind === 'remote' || change.kind === 'settings') this.holdLayout();
    if (change.kind === 'toggle') {
      if (change.expanded) project.focus = change.id;
      else {
        const owner = motion.pose?.tiles.get(change.id);
        if (owner && this.visibleInCanvas()(owner)) project.recovery = change.id;
      }
    }
    Object.assign(project, actions, { tasks, preview });
    for (const id of views.keys()) {
      if (slots.has(id)) continue;
      if (inspected === id) this.closeInspector();
      if (project.focus === id) project.focus = undefined;
      views.delete(id);
    }
    let replaced = false;
    for (const [id, { detail }] of slots) {
      let view = views.get(id);
      if (view?.detail && (!detail || detail.started_at !== view.detail.started_at || detail.version < view.detail.version)) {
        if (inspected === id) this.closeInspector();
        motion.removeGroup(id);
        view = undefined;
        replaced = true;
      }
      if (!view) {
        const shared = densityControl === 'global' ? new HistoryView(this.single.live.compactMode) : undefined;
        views.set(id, view = new ExecutionView(shared));
      }
      if (switched && densityControl === 'global') {
        view.live.compactMode = this.single.live.compactMode;
        if (view.live.compactMode === 'full') view.unfold();
      }
      view.update(detail, detail ? seen(detail) : 0);
    }
    if (!project.focus && views.size) project.focus = defaultExpandedTaskId(tasks.filter(t => views.has(t.task_id)));
    const pending = project.pending;
    const animate = !replaced && !pending &&
      (change.kind === 'toggle' || change.kind === 'detail' || switched || motion.animating);
    this.draw(animate);
    const selected = this.inspector.dataset.eventId;
    if (selected && inspected && (views.get(inspected)?.tree !== inspectedTree ||
        this.inspector.lang !== document.documentElement.lang)) this.renderInspector(selected, this.inspector.scrollTop);

    if (pending) {
      for (const id of pending.initialSlots) {
        const slot = slots.get(id);
        if (slot && !slot.detail && !slot.error) return;
      }
      project.pending = undefined;
      this.target = pending.mode === 'fit' ? 'all' : 'latest';
      this.center(false);
    } else if (change.kind === 'poll' && !views.size && this.target !== 'manual' && !motion.animating) {
      this.center(false);
    }
  }

  show(task: Detail | undefined, read: number, reset = false) {
    const entering = !!this.project && !!task;
    if (this.project) {
      reset = true;
      this.project.motion.dispose();
      this.project = undefined;
      this.camera.setCompositeFit();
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
    this.holdLayout();
    this.draw(true);
  }

  get hasFullViewFolds() {
    const folded = (view: ExecutionView) => view.live.compactMode === 'full' && view.folded.size > 0;
    return this.project ? [...this.project.views.values()].some(folded) : !this.replay && folded(this.single);
  }

  setVisibleNodeKinds(visible: ReadonlySet<NodeKind>, reset = false) {
    // An absent mask keeps Full replay on its incremental path.
    this.visibleNodeKinds = visible.size === NODE_KINDS.length ? undefined : visible;
    if (this.project) {
      this.holdLayout();
      if (reset) for (const view of this.project.views.values()) view.unfold();
      this.draw();
      const selected = this.inspector.dataset.eventId;
      if (selected) this.renderInspector(selected, this.inspector.scrollTop);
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

  private draw(animate = false) {
    const stage = byId('canvas-stage');
    const compact = innerWidth <= 560;
    stage.dataset.level = this.project ? 'project' : 'task';
    stage.dataset.layout = compact ? 'compact' : 'desktop';
    const project = this.project;
    const focus = project && this.projectFocus(project);
    byId('spotlight').hidden = !!project && !project.views.size;
    const hidden = project ? !project.views.size : !this.single.events.length;
    byId('node-filter').hidden = hidden;
    byId('view-mode').hidden = hidden || project?.densityControl === 'per-task';
    this.modeButtons(this.single.live);
    if (project) {
      this.drawProject(project, compact, animate);
      focus?.();
      return;
    }
    this.elements.clear();
    const nodes = document.createDocumentFragment();
    const frames = document.createDocumentFragment();
    const links: SVGPathElement[] = [];
    this.layout(this.single, compact);
    this.paintExecution(this.single, nodes, frames, links);
    this.minimap.draw(this.single.scene);
    this.sizeEdges(this.single.scene.bounds);
    this.updateTopics();
    byId('links').replaceChildren(...links);
    byId('frames').replaceChildren(frames);
    byId('tiles').replaceChildren(nodes);
  }

  private layout(view: ExecutionView, compact: boolean, taskId?: string) {
    const options = this.options(view.live, taskId);
    const stamp = JSON.stringify([compact, options.compactMode, options.focusedId, options.spotlight,
      options.visibleNodeKinds && [...options.visibleNodeKinds]]);
    if (!view.dirty && view.stamp === stamp) return;
    // Only this fold uses the previous tile coordinates. Subsequent filter,
    // density and viewport changes start from their own scene bounds.
    const anchor = view.foldAnchor;
    view.foldAnchor = undefined;
    view.projection = projectTree(view.tree, { ...options, foldedBranchIds: view.folded });
    view.live.remember(view.projection);
    view.scene = view.projection.items.length ? layoutTree(view.projection, undefined, compact, anchor) :
      { tiles: new Map(), edges: [], frames: [], bounds: { x: 0, y: 0, width: 0, height: 0 } };
    const bounds = view.scene.bounds;
    // Keep spare space above/left when a fold shrinks the scene. Normalizing
    // to the new frame minimum would undo the clicked tile's displacement.
    const x = anchor ? Math.min(bounds.x, view.body.x) : bounds.x;
    const y = anchor ? Math.min(bounds.y, view.body.y) : bounds.y;
    view.body = { x, y, width: bounds.width + bounds.x - x, height: bounds.height + bounds.y - y };
    view.dirty = false;
    view.stamp = stamp;
  }

  private paintExecution(view: ExecutionView, nodes: DocumentFragment, frames: DocumentFragment,
      links: SVGPathElement[], taskId?: string) {
    const selected = this.inspector.dataset;
    for (const box of view.scene.frames) {
      const area = frame(box, view.year);
      if (taskId) area.dataset.taskId = taskId;
      frames.append(area);
    }
    for (const link of view.scene.edges) {
      const path = edge(link);
      if (taskId) path.dataset.taskId = taskId;
      links.push(path);
    }
    for (const [id, box] of view.scene.tiles) {
      const card = tile(box, view.read, view.folded.has(id), view.year,
        event => this.inspect(event, taskId), item => this.toggle(item, taskId),
        view.projection!.membership.get(box.node.event.event_id));
      if (taskId) card.dataset.taskId = taskId;
      card.classList.toggle('selected', id === selected.eventId && taskId === selected.taskId);
      this.elements.set(slotItemKey(taskId, id), card);
      nodes.append(card);
    }
  }

  private projectFocus(project: ProjectView) {
    const active = document.activeElement;
    if (!(active instanceof HTMLButtonElement)) return;
    const owner = active.closest<HTMLElement>('[data-task-id]');
    const id = owner?.dataset.taskId ?? (active.closest('#view-mode') ? project.focus : undefined);
    if (!id) return;
    const item = owner?.dataset.eventId ?? owner?.dataset.capsuleId;
    const action = ['project-expand', 'project-open', 'project-preview', 'cluster-toggle', 'branch-toggle', 'node-open']
      .find(name => active.classList.contains(name));
    if (!action && !active.dataset.mode) return;
    return () => {
      if (document.querySelector('dialog[open]')) return;
      const root = item ? this.elements.get(slotItemKey(id, item)) : project.headers.get(id) ?? project.motion.shells.get(id);
      const replacement = action ? root?.querySelector<HTMLButtonElement>('.' + action) :
        root?.querySelector<HTMLButtonElement>('.slot-density [aria-pressed=true]') ??
        byId('view-mode').querySelector<HTMLButtonElement>('[aria-pressed=true]');
      replacement?.focus({ preventScroll: true });
    };
  }

  private drawProject(project: ProjectView, compact: boolean, animate: boolean) {
    byId('no-matches').hidden = true;
    byId('subtopics').hidden = true;
    byId('subtopics').replaceChildren();
    const { tasks, views, headers, motion } = project;
    const map = layoutProject(tasks, compact);
    const inputs = new Map<string, Box>();
    for (const [id, view] of views) {
      this.layout(view, compact, id);
      inputs.set(id, view.body);
    }
    const layout = project.layout = composeProject(map, inputs, compact);
    const { bounds, slots } = layout;
    const viewport = this.viewport();
    this.camera.setCompositeFit(slots.size ? Math.min(viewport.width / bounds.width, viewport.height / bounds.height) : undefined);
    project.latest = layout.latest;
    this.elements.clear();
    headers.clear();
    const bars = document.createDocumentFragment();
    for (const box of layout.tiles.values()) {
      const task = box.task, id = task.task_id;
      const slot = slots.get(id);
      const shell = motion.shell(id);
      const unread = task.version - seen(task);
      const language = document.documentElement.lang;
      // A fresh index may contain new objects for identical summaries.
      const summary = slot ? undefined : JSON.stringify([task, unread, language]);
      if (summary && motion.summaries.get(shell) === summary) continue;
      shell.classList.toggle('project-slot', !!slot);
      shell.classList.toggle('dead-end', task.status === 'failed' || task.status === 'cancelled');
      shell.dataset.status = task.status;
      shell.dataset.tone = projectTone(task.status);
      shell.oncontextmenu = event => {
        event.preventDefault();
        project.preview(id);
      };
      shell.replaceChildren();
      if (!slot) {
        delete shell.dataset.state;
        shell.removeAttribute('aria-busy');
        motion.summaries.set(shell, summary!);
        shell.append(projectTile(box, unread, project.open, key => project.preview(key), key => project.toggle(key)));
        shell.querySelector('.project-expand')!.setAttribute('aria-controls', shell.id);
        continue;
      }
      motion.summaries.delete(shell);
      const view = views.get(id)!;
      const state = project.slots.get(id)?.error ? 'error' : !view.detail ? 'loading' :
        view.scene.tiles.size ? 'ready' : 'empty';
      shell.dataset.state = state;
      shell.setAttribute('aria-busy', String(state === 'loading'));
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
      const header = this.slotHeader(project, task, view, status);
      header.querySelector('.project-expand')!.setAttribute('aria-controls', shell.id);
      headers.set(id, header);
      bars.append(header);
      const group = motion.group(id);
      if (group.scene !== view.scene || group.language !== language) {
        const nodes = document.createDocumentFragment(), frames = document.createDocumentFragment();
        const links: SVGPathElement[] = [];
        this.paintExecution(view, nodes, frames, links, id);
        group.frames.replaceChildren(frames);
        group.tiles.replaceChildren(nodes);
        group.edges.replaceChildren(...links);
        group.scene = view.scene;
        group.language = language;
        group.anchors = undefined;
      } else {
        for (const card of group.tiles.children as HTMLCollectionOf<HTMLElement>) {
          const item = card.dataset.eventId ?? card.dataset.capsuleId!;
          this.elements.set(slotItemKey(id, item), card);
        }
      }
      if (!group.anchors || group.status !== task.status) {
        group.anchors = handoffAnchors(task, view.projection, view.scene);
        group.status = task.status;
      }
      if (state === 'ready') motion.anchors.set(id, group.anchors);
      else motion.anchors.delete(id);
      if (id === (project.pending?.focusId ?? project.focus)) {
        const latest = view.projection?.latest;
        const node = latest && view.scene.tiles.get(latest.id);
        project.latest = node ? translate(node, slot.origin) : slot;
      }
    }
    byId('project-headers').replaceChildren(bars);
    this.headerArea = undefined;
    const from = motion.pose?.bounds;
    if (from && animate) {
      // Composed and interpolated maps share the same (0, 0) origin.
      this.sizeEdges({ x: 0, y: 0, width: Math.max(from.width, bounds.width), height: Math.max(from.height, bounds.height) });
      this.bounds = bounds;
    }
    motion.present(layout, compact, animate && !this.camera.reducedMotion, this.camera,
      () => this.syncProjectHeaders(this.camera.current), () => {
        this.sizeEdges(bounds);
        this.minimap.draw(layout, views);
        this.recoverCollapse(project);
      });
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
    header.dataset.tone = projectTone(task.status);
    header.setAttribute('role', 'group');
    header.setAttribute('aria-label', id);
    header.oncontextmenu = event => {
      event.preventDefault();
      project.preview(id);
    };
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
    const peek = button('project-slot-action project-preview', t('预览任务 ', 'Preview task ') + id,
      () => project.preview(id), icon('eye'));
    peek.title = t('预览任务', 'Preview task');
    const toggle = button('project-slot-action project-expand', collapse + ' ' + id, () => project.toggle(id), collapse);
    toggle.setAttribute('aria-expanded', 'true');
    toggle.title = collapse;
    const open = button('project-slot-action project-open', focus + ' ' + id, () => project.open(id), focus);
    open.title = focus;
    header.append(peek, toggle, open);
    return header;
  }

  private measureHeaders() {
    const safe = { left: 8, right: innerWidth - 8, top: innerWidth < 760 ? 94 : 68,
      bottom: innerHeight - (innerWidth <= 1060 ? 100 : 72) };
    if (!this.inspector.hidden) {
      const rect = this.inspector.getBoundingClientRect();
      if (innerWidth <= 740) safe.bottom = Math.min(safe.bottom, rect.top - 8);
      else safe.right = Math.min(safe.right, rect.left - 8);
    }
    const minimap = byId('minimap').getBoundingClientRect();
    return { safe, minimap };
  }

  private syncProjectHeaders(view: View) {
    if (!this.project?.headers.size) return;
    const { safe, minimap } = this.headerArea ??= this.measureHeaders();
    const placed: Box[] = [];
    const { pad } = projectMetrics(narrow.matches);
    const pose = this.project.motion.pose ?? this.project.layout;
    const preferred = this.inspector.dataset.taskId ?? this.project.focus;
    const headers = [...this.project.headers];
    headers.sort(([a], [b]) => Number(b === preferred) - Number(a === preferred));
    for (const [id, header] of headers) {
      const slot = pose.slots.get(id) ?? this.project.layout.slots.get(id)!;
      let box = headerBox(slot, view, safe, 38, placed, pad);
      if (box && minimap.width && box.y + box.height > minimap.top - 4 && box.x + box.width > minimap.left - 4) {
        const area = minimap.left - safe.left >= 184 ? { ...safe, right: minimap.left - 4 } :
          { ...safe, bottom: Math.min(safe.bottom, minimap.top - 4) };
        box = headerBox(slot, view, area, 38, placed, pad);
      }
      header.hidden = !box;
      if (!box) continue;
      placed.push(box);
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
    this.holdLayout();
    const execution = this.execution(taskId);
    const projection = execution.projection;
    const capsule = projection?.capsules.get(id);
    const first = capsule?.members[0].event.event_id;
    const source = capsule?.expanded ? first! : id;
    const target = capsule && !capsule.expanded ? first! : id;
    const anchor = execution.scene.tiles.get(source);
    execution.foldAnchor = anchor && { id: target, x: anchor.x, y: anchor.y };
    execution.dirty = true;
    if (projection && capsule) {
      const view = this.replay?.view ?? execution.live;
      if (capsule.expanded) view.collapse(capsule, projection);
      else view.expand(capsule);
    } else {
      if (this.replay || !execution.tree.nodes.has(id)) return;
      if (execution.folded.has(id)) execution.folded.delete(id);
      else execution.folded.add(id);
    }
    this.dismiss();
    this.closeInspector();
    if (this.replay) {
      this.replay.follow = false;
      this.showReplayCursor(this.replay.cursor);
    } else this.draw();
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

  // Split the screen around overlays instead of treating a covered corner
  // as either fully visible or an obstruction across the entire canvas.
  private safeRegions() {
    let regions = [this.viewport()];
    for (const overlay of document.querySelectorAll<HTMLElement>('.dock, #node-inspector, #minimap')) {
      if (overlay.hidden) continue;
      const { left, right, top, bottom, width, height } = overlay.getBoundingClientRect();
      if (!width || !height) continue;
      regions = regions.flatMap(box => {
        const { x, y, width, height } = box;
        const end = x + width, base = y + height;
        if (right <= x || bottom <= y || left >= end || top >= base) return [box];
        const mid = Math.max(y, top), span = Math.min(base, bottom) - mid;
        return [
          { x, y, width, height: top - y },
          { x, y: bottom, width, height: base - bottom },
          { x, y: mid, width: left - x, height: span },
          { x: right, y: mid, width: end - right, height: span },
        ].filter(r => r.width > 0 && r.height > 0);
      });
    }
    return regions.sort((a, b) => b.width * b.height - a.width * a.height);
  }

  private visibleInCanvas(regions = this.safeRegions()) {
    const { x, y, zoom } = this.camera.current;
    const world = regions.map(r => ({
      left: (r.x - x) / zoom, top: (r.y - y) / zoom,
      right: (r.x + r.width - x) / zoom, bottom: (r.y + r.height - y) / zoom,
    }));
    return (box: Box) => world.some(r => box.x < r.right && box.x + box.width > r.left &&
      box.y < r.bottom && box.y + box.height > r.top);
  }

  private recoverCollapse(project: ProjectView) {
    const id = project.recovery;
    project.recovery = undefined;
    if (!id || this.project !== project || project.views.has(id)) return;
    const { slots, tiles } = project.layout;
    const owner = tiles.get(id);
    if (!owner) return;
    const regions = this.safeRegions();
    const visible = this.visibleInCanvas(regions);
    for (const [task, box] of tiles) {
      const slot = slots.get(task);
      if (!slot) {
        if (visible(box)) return;
      } else if (visible(slot)) {
        for (const node of project.views.get(task)!.scene.tiles.values()) {
          if (visible(translate(node, slot.origin))) return;
        }
      }
    }
    if (regions.length) this.camera.ensureVisible(owner, regions[0], false, true);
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
    this.cancelProjectIntent();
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
    this.headerArea = undefined;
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
    this.cancelProjectIntent();
    if (taskId) this.inspector.dataset.taskId = taskId;
    this.renderInspector(id, 0);
    if (this.replay) {
      if (capsule && !capsule.expanded) this.showReplayCursor(this.replay.cursor);
      else this.patchReplay();
    } else if (!this.elements.has(key) && execution.projection?.states.get(id) !== 'masked') {
      // Explicit inspection can reveal a previously folded branch even when
      // its focused ID and filter mask already match the cached projection.
      for (let p = node.parent; p; p = p.parent) execution.folded.delete(p.event.event_id);
      execution.dirty = true;
      execution.foldAnchor = undefined;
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
    this.headerArea = undefined;
    this.inspector.scrollTop = scroll;
    this.syncProjectHeaders(this.camera.current);
  }
}
