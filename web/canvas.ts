import { archive, reviewCard } from './archive.js';
import type { DecisionReviews, ReviewMap } from './decision-reviews.js';
import { Camera } from './camera.js';
import { createReplayPlan, curve, layoutTree, type Box } from './layout.js';
import { Minimap } from './minimap.js';
import { seen } from './preferences.js';
import type { Reminders } from './reminders.js';
import { layoutProject, projectEdge, projectTile } from './project.js';
import { edge, frame, tile, tone, topicLabel } from './tiles.js';
import { setupTopicRail } from './topic-rail.js';
import { capsuleId, NODE_KINDS, nodeKind, projectTree, type Capsule, type NodeKind, type ProjectedTree } from './projection.js';
import { t } from './i18n.js';
import { buildTree, parallel } from './tree.js';
import { button, type Detail, type Summary } from './ui.js';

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

export class TreeCanvas {
  private tree = buildTree([]);
  private live = new HistoryView('compact');
  private projection?: ProjectedTree;
  private visibleNodeKinds?: ReadonlySet<NodeKind>;
  private folded = new Set<string>();
  private foldAnchor?: string;
  private scene = layoutTree(this.tree);
  private project?: { tasks: Summary[]; open: (id: string) => void; preview: (id: string) => void; latest?: Box };
  private bounds = this.scene.bounds;
  private escapeArmed = false;
  private elements = new Map<string, HTMLElement>();
  private read = 0;
  private year = false;
  private events: Detail['events'] = [];
  private minimap: Minimap;
  private target: 'latest' | 'all' | 'manual' | number = 'latest';
  private inspector = byId('node-inspector');
  private camera: Camera;
  private refreshRail = setupTopicRail();

  constructor(private dismiss: () => void) {
    this.minimap = new Minimap((x, y, animate) => {
      this.closeInspector();
      this.camera.centerAt(x, y, animate);
    });
    this.camera = new Camera(() => {
      if (this.replay) this.replay.follow = false;
      this.escapeArmed = false;
      if (this.target !== 'manual') {
        this.target = 'manual';
        byId('subtopics').querySelector('[aria-pressed=true]')?.setAttribute('aria-pressed', 'false');
      }
    },
      () => { dismiss(); this.closeInspector(); }, () => this.fitTree(), view => {
        this.minimap.update(view);
        if (this.replay && !this.presenting) this.patchReplay();
      });
    byId('fit').onclick = () => this.fitTree();
    for (const option of byId('view-mode').querySelectorAll('button')) {
      option.onclick = () => {
        const view = this.replay?.view ?? this.live;
        const mode = option.dataset.mode === 'condensed' ? 'compact' : 'full';
        if (view.compactMode === mode) return;
        this.dismiss();
        view.compactMode = mode;
        if (this.replay) {
          this.showReplayCursor(this.replay.cursor);
          if (!this.inspector.hidden) this.center(false);
          return;
        }
        if (mode === 'full') this.unfold();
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
      const current = this.tree.nodes.get(this.inspector.dataset.eventId!)!;
      const next = e.key === 'ArrowUp' || e.key === 'ArrowDown'
        ? parallel(current, e.key === 'ArrowUp' ? -1 : 1)?.event
        : this.events[current.event.seq - 1 + (e.key === 'ArrowRight' ? 1 : -1)];
      if (next) this.inspect(next.event_id);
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
  }

  private replay?: {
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
      return this.tree.segments[this.target]?.roots[0].event.seq;
  }

  startReplay?: (cursor: number) => void;
  reminders?: Reminders;
  reviews?: DecisionReviews;
  showCategory?: (kind: NodeKind) => void;

  beginReplay(events: Detail['events'], read: number, cursor: number, pause: () => void, reproject: () => void) {
    this.endReplay();
    this.closeInspector();
    this.camera.stop();
    this.events = events;
    this.read = read;
    const firstYear = new Date(events[0].received_at).getFullYear();
    this.replay = {
      cursor, follow: true, narrow: narrow.matches, pause, reproject,
      yearChange: events.find(e => new Date(e.received_at).getFullYear() !== firstYear)?.seq ?? Infinity,
      plan: createReplayPlan(events, read, narrow.matches), view: new HistoryView('full'),
      cards: new Map(), links: new Map(), frames: new Map(),
    };
    this.target = 'manual';
    this.escapeArmed = false;
    this.projection = undefined;
    this.elements.clear();
    this.minimap.clear();
    for (const id of ['tiles', 'links', 'frames', 'subtopics']) byId(id).replaceChildren();
    byId('view-mode').hidden = false;
    this.showReplayCursor(cursor, true);
  }

  showReplayCursor(cursor: number, entering = false) {
    const replay = this.replay!;
    const inspected = this.inspector.dataset.eventId;
    if (inspected && this.tree.nodes.get(inspected)!.event.seq > cursor) {
      this.camera.stop();
      this.closeInspector();
    }
    if (replay.narrow !== narrow.matches) {
      replay.narrow = narrow.matches;
      replay.plan = createReplayPlan(this.events, this.read, replay.narrow);
    }
    byId('canvas-stage').dataset.layout = replay.narrow ? 'compact' : 'desktop';
    replay.cursor = cursor;
    this.year = cursor >= replay.yearChange;
    this.modeButtons(replay.view);
    const { tree, scene, projection } = replay.plan.at(cursor, this.options(replay.view));
    this.projection = projection;
    replay.view.remember(projection);
    replay.head = projection ? projection.bySeq[cursor]?.id : this.events[cursor - 1].event_id;
    replay.followTarget = replay.head ?? projection?.latest?.id;
    this.hiddenLabel();
    // A replacement plan owns new segment objects. Within a plan, legacy
    // decision links stay in the same segment and labels never change.
    if (this.tree !== tree) byId('subtopics').replaceChildren();
    this.tree = tree;
    this.scene = scene;
    this.bounds = scene.bounds;
    const svg = byId('canvas-edges');
    svg.setAttribute('width', String(this.bounds.width));
    svg.setAttribute('height', String(this.bounds.height));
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
    const box = id && this.scene.tiles.get(id);
    if (box) this.camera.ensureVisible(box, this.viewport(), center);
  }

  endReplay() {
    if (!this.replay) return;
    this.camera.stop();
    this.projection = undefined;
    this.replay = undefined;
    this.closeInspector();
    this.elements.clear();
    this.events = [];
    this.target = 'latest';
    this.escapeArmed = false;
    this.tree = buildTree([]);
    this.scene = layoutTree(this.tree);
    this.bounds = this.scene.bounds;
    this.minimap.clear();
    this.camera.flyTo(0, 0, 1, false);
    for (const id of ['tiles', 'links', 'frames', 'subtopics']) byId(id).replaceChildren();
  }

  private patchReplay() {
    const replay = this.replay!;
    const { tiles, frames, edges } = this.scene;
    const head = replay.head;
    const selected = this.inspector.dataset.eventId;
    const focused = document.activeElement?.closest<HTMLElement>('.node, .cluster');
    const focus = focused?.dataset.eventId ?? focused?.dataset.capsuleId;
    const view = this.camera.visibleArea(240);
    const cull = this.events.length > 200;
    const outside = (x: number, y: number, right: number, bottom: number) => cull &&
      (right < view.x || x > view.x + view.width || bottom < view.y || y > view.y + view.height);
    const visible = (box: Box) => !outside(box.x, box.y, box.x + box.width, box.y + box.height);
    const keep = new Set<string>();
    const language = document.documentElement.lang;
    for (const [id, box] of tiles) {
      if (id !== head && id !== selected && id !== focus && !visible(box)) continue;
      keep.add(id);
      const { node } = box;
      const cluster = this.projection?.membership.get(node.event.event_id);
      const stamp = [language, this.year, box.x, box.y, box.width, node.parent?.event.seq, node.closure?.seq,
        cluster?.id, cluster?.count, cluster?.unread, cluster?.expanded,
        node.latest.seq, node.children.length, node.outcome].join('/');
      let card = this.elements.get(id);
      if (!card || replay.cards.get(id) !== stamp) {
        const next = tile(box, this.read, false, this.year, this.inspect, this.toggle, cluster, true);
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
      const stamp = [language, this.year, box.x, box.y, box.width, box.height, box.segment.end].join('/');
      const prev = replay.frames.get(key);
      if (prev?.stamp === stamp) continue;
      const element = frame(box, this.year);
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
    recovery.hidden = !this.events.length || !!this.scene.tiles.size;
    if (!recovery.hidden) {
      recovery.querySelector('p')!.textContent = this.visibleNodeKinds?.size === 0
        ? t('所有节点类型均已隐藏。', 'All node types are hidden.')
        : t('当前没有符合所选类型的节点。', 'No visible nodes match the selected node types.');
    }
    const strip = byId('subtopics');
    const frames = this.scene.frames;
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

  showProject(tasks: Summary[], open: (id: string) => void, preview: (id: string) => void) {
    const entering = !this.project && this.events.length > 0;
    if (!this.project || this.project.tasks[0].project !== tasks[0].project) {
      this.closeInspector();
      this.target = 'latest';
      this.escapeArmed = false;
      this.elements.clear();
      this.events = [];
      this.tree = buildTree([]);
      this.projection = undefined;
      this.scene = layoutTree(this.tree);
    }
    this.project = { tasks, open, preview };
    this.draw();
    this.center(entering, entering ? 1.2 : undefined);
  }

  show(task: Detail | undefined, read: number, reset = false) {
    const entering = !!this.project && !!task;
    this.project = undefined;
    reset ||= entering;
    if (reset) {
      this.live = new HistoryView('compact');
      this.escapeArmed = false;
      this.unfold();
      this.target = 'latest';
      this.closeInspector();
    }
    const selected = this.inspector.dataset.eventId;
    const changed = this.events !== task?.events;
    this.events = task?.events ?? [];
    this.tree = buildTree(this.events, read);
    const firstYear = new Date(this.events[0]?.received_at).getFullYear();
    this.year = this.events.some(e => new Date(e.received_at).getFullYear() !== firstYear);
    this.read = read;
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

  private options(view: HistoryView) {
    return {
      ...view, visibleNodeKinds: this.visibleNodeKinds, focusedId: this.inspector.dataset.eventId,
      spotlight: byId('canvas-stage').classList.contains('spotlight'), seen: this.read,
    };
  }

  private unfold() {
    this.folded.clear();
    this.foldAnchor = undefined;
  }

  get hasFullViewFolds() {
    return !this.replay && this.live.compactMode === 'full' && this.folded.size > 0;
  }

  setVisibleNodeKinds(visible: ReadonlySet<NodeKind>, reset = false) {
    // An absent mask keeps Full replay on its incremental path.
    this.visibleNodeKinds = visible.size === NODE_KINDS.length ? undefined : visible;
    if (!this.events.length) return;
    // A throttled scrub may already have advanced the raw cursor.
    if (this.replay) return this.replay.reproject();
    if (reset && this.hasFullViewFolds) this.unfold();
    const empty = !this.scene.tiles.size;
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
    byId('spotlight').hidden = !!this.project;
    const modes = byId('view-mode');
    byId('node-filter').hidden = modes.hidden = !this.events.length;
    this.modeButtons(this.live);
    if (this.project) {
      byId('no-matches').hidden = true;
      const { tasks, open, preview } = this.project;
      const map = layoutProject(tasks, compact);
      this.project.latest = map.latest;
      this.minimap.draw(map);
      this.drawEdges(map.bounds, map.edges.map(projectEdge));
      byId('frames').replaceChildren();
      byId('subtopics').hidden = true;
      byId('subtopics').replaceChildren();
      byId('tiles').replaceChildren(...Array.from(map.tiles.values(), box =>
        projectTile(box, box.task.version - seen(box.task), open, preview)));
      return;
    }
    const anchor = this.foldAnchor ? this.scene.tiles.get(this.foldAnchor) : undefined;
    this.projection = projectTree(this.tree, { ...this.options(this.live), foldedBranchIds: this.folded });
    this.live.remember(this.projection);
    this.scene = layoutTree(this.projection, undefined, compact, anchor);
    const { frames, tiles, edges, bounds } = this.scene;
    this.minimap.draw(this.scene);
    byId('frames').replaceChildren(...frames.map(f => frame(f, this.year)));
    this.drawEdges(bounds, edges.map(edge));
    this.elements.clear();
    const nodes = document.createDocumentFragment();
    for (const [id, box] of tiles) {
      const card = tile(box, this.read, this.folded.has(id), this.year, this.inspect, this.toggle,
        this.projection.membership.get(box.node.event.event_id));
      card.classList.toggle('selected', id === this.inspector.dataset.eventId);
      this.elements.set(id, card);
      nodes.append(card);
    }
    byId('tiles').replaceChildren(nodes);
    this.updateTopics();
  }

  private drawEdges(bounds: Box, edges: SVGPathElement[]) {
    this.bounds = bounds;
    const svg = byId('canvas-edges');
    svg.setAttribute('width', String(bounds.width));
    svg.setAttribute('height', String(bounds.height));
    byId('links').replaceChildren(...edges);
  }

  private toggle = (id: string) => {
    this.replay?.pause();
    this.camera.hold();
    const projection = this.projection;
    const capsule = projection?.capsules.get(id);
    if (projection && capsule) {
      const view = this.replay?.view ?? this.live;
      if (capsule.expanded) view.collapse(capsule, projection);
      else view.expand(capsule);
    } else {
      if (this.replay || !this.tree.nodes.has(id)) return;
      this.foldAnchor = id;
      if (this.folded.has(id)) this.folded.delete(id);
      else this.folded.add(id);
    }
    this.dismiss();
    this.closeInspector();
    if (this.replay) {
      this.replay.follow = false;
      this.showReplayCursor(this.replay.cursor);
    } else this.draw();
    const target = capsule && !capsule.expanded ? capsule.members[0].event.event_id : id;
    this.elements.get(target)?.querySelector<HTMLButtonElement>('.cluster-toggle, .branch-toggle')?.focus({ preventScroll: true });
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
    const item = this.projection?.latest;
    return item && this.scene.tiles.get(item.id);
  }

  // A filter can remove the selected stage. Retire its selection without
  // moving the camera, but keep the target while the whole scene is empty.
  private resolveStage() {
    if (typeof this.target !== 'number' || !this.bounds.width) return;
    const frame = this.scene.frames.find(f => f.segment.index === this.target);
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
      const selected = this.scene.tiles.get(this.inspector.dataset.eventId!);
      if (!selected) return;
      const rect = this.inspector.getBoundingClientRect();
      if (innerWidth <= 740) viewport.height = Math.max(48, rect.top - viewport.y - 16);
      else viewport.width = rect.left - viewport.x - 24;
      this.camera.fit(selected, viewport, 1.56, animate);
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
    this.elements.get(this.inspector.dataset.eventId!)?.classList.remove('selected');
    this.inspector.hidden = true;
    delete this.inspector.dataset.eventId;
    delete this.inspector.dataset.tone;
    this.inspector.replaceChildren();
    return true;
  }

  inspect = (id: string) => {
    // A pending drag can commit synchronously while pausing. Resolve the
    // inspection target only after that projection is current.
    this.replay?.pause();
    const node = this.tree.nodes.get(id);
    if (!node) return;
    this.escapeArmed = false;
    this.dismiss();
    this.closeInspector();
    if (this.replay) this.replay.follow = false;
    const capsule = this.projection?.membership.get(id);
    if (capsule) (this.replay?.view ?? this.live).expand(capsule);
    this.renderInspector(id, 0);
    if (this.replay) {
      if (capsule && !capsule.expanded) this.showReplayCursor(this.replay.cursor);
      else this.patchReplay();
    } else if (!this.elements.has(id) && this.projection?.states.get(id) !== 'masked') {
      for (let p = node.parent; p; p = p.parent) this.folded.delete(p.event.event_id);
      this.draw();
    }
    const card = this.elements.get(id);
    card?.classList.add('selected');
    const control = card?.querySelector<HTMLButtonElement>('.node-open') ??
      this.inspector.querySelector<HTMLButtonElement>('.show-category');
    control?.focus({ preventScroll: true });
    this.target = 'manual';
    this.center(true);
  };

  get inspectedDecision() {
    const id = this.inspector.dataset.eventId;
    const event = !this.replay && id ? this.tree.nodes.get(id)?.event : undefined;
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

  private renderInspector(id: string, scroll: number) {
    const node = this.tree.nodes.get(id)!;
    const showKind = this.projection?.states.get(id) === 'masked' ? () => {
      this.showCategory!(nodeKind(node));
      this.inspect(id);
    } : undefined;
    this.inspector.replaceChildren(archive(node, this.tree, this.inspect, () => this.closeInspector(),
      this.events, this.replay ? undefined : this.startReplay, showKind,
      !this.replay && node.event.type === 'problem' ? this.reminders?.show(node.event.seq) : undefined,
      !this.replay && node.event.type === 'decision' ? this.reviews?.show().get(node.event.seq) : undefined));
    this.inspector.dataset.eventId = id;
    this.inspector.dataset.tone = tone(node);
    this.inspector.hidden = false;
    this.inspector.scrollTop = scroll;
  }
}
