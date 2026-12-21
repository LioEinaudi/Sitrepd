import { archive } from './archive.js';
import { Camera } from './camera.js';
import { createReplayPlan, curve, layoutTree, type Box } from './layout.js';
import { Minimap } from './minimap.js';
import { seen } from './preferences.js';
import { layoutProject, projectEdge, projectTile } from './project.js';
import { edge, frame, tile, tone, topicLabel } from './tiles.js';
import { setupTopicRail } from './topic-rail.js';
import { buildTree, parallel, progressClusters } from './tree.js';
import { button, type Detail, type Summary } from './ui.js';

const narrow = matchMedia('(max-width: 560px)');
const byId = (id: string) => document.getElementById(id)!;

export class TreeCanvas {
  private tree = buildTree([]);
  private condensed = true;
  private clusters = progressClusters(this.tree);
  private folded = new Set<string>();
  private foldAnchor?: string;
  private scene = layoutTree(this.tree);
  private project?: { tasks: Summary[]; open: (id: string) => void; preview: (id: string) => void };
  private bounds = this.scene.bounds;
  private escapeArmed = false;
  private elements = new Map<string, HTMLElement>();
  private read = 0;
  private year = false;
  private events: Detail['events'] = [];
  private minimap: Minimap;
  private target: 'all' | 'manual' | number = 'all';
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
        if (this.replay) return;
        const condensed = option.dataset.mode === 'condensed';
        if (this.condensed === condensed) return;
        this.dismiss();
        this.condensed = condensed;
        this.clusters = condensed ? progressClusters(this.tree) : new Map();
        if (!condensed) {
          this.folded.clear();
          this.foldAnchor = undefined;
        }
        if (this.target === 'manual' && this.inspector.hidden) this.target = 'all';
        this.draw();
        this.center(true);
      };
    }
    document.addEventListener('keydown', e => {
      if (this.inspector.hidden || e.isComposing || e.defaultPrevented || e.altKey || e.metaKey || e.ctrlKey ||
          e.shiftKey || document.querySelector('dialog[open]') ||
          (e.target as Element).closest('input,textarea,select,[contenteditable]')) return;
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
    compact: boolean;
    plan: ReturnType<typeof createReplayPlan>;
    yearChange: number;
    pause: () => void;
    liveClusters: ReturnType<typeof progressClusters>;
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

  beginReplay(events: Detail['events'], read: number, cursor: number, pause: () => void) {
    this.endReplay();
    this.closeInspector();
    this.camera.stop();
    this.events = events;
    this.read = read;
    const firstYear = new Date(events[0].received_at).getFullYear();
    this.replay = {
      cursor, follow: true, compact: narrow.matches, pause,
      yearChange: events.find(e => new Date(e.received_at).getFullYear() !== firstYear)?.seq ?? Infinity,
      plan: createReplayPlan(events, read, narrow.matches), liveClusters: this.clusters,
      cards: new Map(), links: new Map(), frames: new Map(),
    };
    this.target = 'manual';
    this.escapeArmed = false;
    this.clusters = new Map();
    this.elements.clear();
    this.minimap.clear();
    for (const id of ['tiles', 'links', 'frames', 'subtopics']) byId(id).replaceChildren();
    byId('view-mode').hidden = true;
    this.showReplayCursor(cursor, true);
  }

  showReplayCursor(cursor: number, entering = false) {
    const replay = this.replay!;
    const inspected = this.inspector.dataset.eventId;
    if (inspected && this.tree.nodes.get(inspected)!.event.seq > cursor) {
      this.camera.stop();
      this.closeInspector();
    }
    if (replay.compact !== narrow.matches) {
      replay.compact = narrow.matches;
      replay.plan = createReplayPlan(this.events, this.read, replay.compact);
    }
    byId('canvas-stage').dataset.layout = replay.compact ? 'compact' : 'desktop';
    replay.cursor = cursor;
    this.year = cursor >= replay.yearChange;
    const { tree, scene } = replay.plan.at(cursor);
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
    const head = scene.tiles.get(this.events[cursor - 1].event_id)!;
    this.presenting = true;
    if (entering) this.camera.fit(head, this.viewport(), 1.1, false);
    else if (replay.follow) this.camera.ensureVisible(head, this.viewport());
    this.presenting = false;
    this.patchReplay();
  }

  followReplay(center = false) {
    if (!this.replay) return;
    this.replay.follow = true;
    byId('subtopics').querySelector('[aria-pressed=true]')?.setAttribute('aria-pressed', 'false');
    this.target = 'manual';
    this.closeInspector();
    const head = this.events[this.replay.cursor - 1];
    this.camera.ensureVisible(this.scene.tiles.get(head.event_id)!, this.viewport(), center);
  }

  endReplay() {
    if (!this.replay) return;
    this.camera.stop();
    this.clusters = this.replay.liveClusters;
    this.replay = undefined;
    this.closeInspector();
    this.elements.clear();
    this.events = [];
    this.target = 'all';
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
    const head = this.events[replay.cursor - 1].event_id;
    const selected = this.inspector.dataset.eventId;
    const focus = document.activeElement?.closest<HTMLElement>('.node')?.dataset.eventId;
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
      const stamp = [language, this.year, box.x, box.y, box.width, node.parent?.event.seq, node.closure?.seq,
        node.latest.seq, node.children.length, node.outcome].join('/');
      let card = this.elements.get(id);
      if (!card || replay.cards.get(id) !== stamp) {
        const next = tile(box, this.read, false, this.year, this.inspect);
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
      const key = kind + '/' + from.node.event.event_id + '/' + to.node.event.event_id;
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
    for (const box of frames) {
      if (!visible(box)) continue;
      const key = box.segment.index;
      const stamp = [language, this.year, box.x, box.y, box.width, box.height, box.segment.end].join('/');
      const prev = replay.frames.get(key);
      if (prev?.stamp === stamp) continue;
      const element = frame(box, this.year);
      if (prev) prev.element.replaceWith(element);
      else byId('frames').append(element);
      replay.frames.set(key, { element, stamp });
    }
    for (const [key, { element }] of replay.frames) {
      if (frames[key] && visible(frames[key])) continue;
      element.remove();
      replay.frames.delete(key);
    }
  }

  private updateTopics() {
    const strip = byId('subtopics');
    const frames = this.scene.frames;
    strip.hidden = !frames.length;
    // Bound the rail during long scrubs, keeping the newest stages reachable.
    const first = this.replay ? Math.max(0, frames.length - 64) : 0;
    if (this.replay) {
      while (strip.firstElementChild && Number((strip.firstElementChild as HTMLElement).dataset.index) < first)
        strip.firstElementChild.remove();
      if (strip.firstElementChild && Number((strip.firstElementChild as HTMLElement).dataset.index) !== first)
        strip.replaceChildren();
      while (strip.childElementCount > frames.length - first) strip.lastElementChild!.remove();
    } else strip.replaceChildren();
    for (let i = first + strip.childElementCount; i < frames.length; i++) {
      const label = topicLabel(frames[i].segment);
      const control = button('subtopic-go', label, () => {
        this.escapeArmed = false;
        this.dismiss();
        this.closeInspector();
        if (this.replay) this.replay.follow = false;
        this.target = i;
        this.center(true);
      }, label);
      control.title = label;
      control.dataset.subtopic = label;
      control.dataset.index = String(i);
      control.setAttribute('aria-pressed', String(this.target === i));
      strip.append(control);
    }
    this.refreshRail();
  }

  showProject(tasks: Summary[], open: (id: string) => void, preview: (id: string) => void) {
    const entering = !this.project && this.events.length > 0;
    if (this.project?.tasks[0]?.project !== tasks[0].project) {
      this.closeInspector();
      this.target = 'all';
      this.escapeArmed = false;
      this.elements.clear();
      this.events = [];
      this.tree = buildTree([]);
      this.clusters.clear();
      this.scene = layoutTree(this.tree);
    }
    this.project = { tasks, open, preview };
    this.draw();
    this.center(entering, entering ? 1.2 : undefined);
  }

  show(task: Detail | undefined, read: number, reset = false) {
    const entering = !!this.project && !!task;
    this.project = undefined;
    if (reset) {
      this.escapeArmed = false;
      this.folded.clear();
      this.foldAnchor = undefined;
      this.target = 'all';
      this.closeInspector();
    }
    const selected = this.inspector.dataset.eventId;
    const changed = this.events !== task?.events;
    this.events = task?.events ?? [];
    this.tree = buildTree(this.events, read);
    if (this.condensed) this.clusters = progressClusters(this.tree, reset ? undefined : this.clusters);
    const firstYear = new Date(this.events[0]?.received_at).getFullYear();
    this.year = this.events.some(e => new Date(e.received_at).getFullYear() !== firstYear);
    this.read = read;
    this.draw();
    if (selected && changed) this.renderInspector(selected, this.inspector.scrollTop);
    this.center(entering, entering ? .78 : undefined);
  }

  relocalize() {
    if (this.replay) {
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

  private draw() {
    const stage = byId('canvas-stage');
    const compact = innerWidth <= 560;
    stage.dataset.level = this.project ? 'project' : 'task';
    stage.dataset.layout = compact ? 'compact' : 'desktop';
    byId('spotlight').hidden = !!this.project;
    const modes = byId('view-mode');
    modes.hidden = !this.events.length;
    for (const option of modes.querySelectorAll('button')) {
      option.setAttribute('aria-pressed', String(option.dataset.mode === (this.condensed ? 'condensed' : 'full')));
    }
    if (this.project) {
      const { tasks, open, preview } = this.project;
      const map = layoutProject(tasks, compact);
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
    // New arrivals can make a previously short run long enough to collapse.
    const active = this.clusters.get(this.inspector.dataset.eventId ?? '');
    if (active) active.expanded = true;
    this.scene = layoutTree(this.tree, this.folded, compact, anchor, this.clusters);
    const { frames, tiles, edges, bounds } = this.scene;
    this.minimap.draw(this.scene);
    byId('frames').replaceChildren(...frames.map(f => frame(f, this.year)));
    this.drawEdges(bounds, edges.map(edge));
    this.elements.clear();
    const nodes = document.createDocumentFragment();
    for (const [id, box] of tiles) {
      const card = tile(box, this.read, this.folded.has(id), this.year, this.inspect, this.toggle, this.clusters.get(id));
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
    this.camera.hold();
    const cluster = this.clusters.get(id);
    if (cluster) cluster.expanded = !cluster.expanded;
    else {
      this.foldAnchor = id;
      if (this.folded.has(id)) this.folded.delete(id);
      else this.folded.add(id);
    }
    this.dismiss();
    this.closeInspector();
    this.draw();
    this.elements.get(id)?.querySelector<HTMLButtonElement>('.cluster-toggle, .branch-toggle')?.focus({ preventScroll: true });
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

  private center(animate: boolean, entryScale?: number) {
    const { frames, tiles } = this.scene;
    if (!this.bounds.width) return;
    const selected = tiles.get(this.inspector.dataset.eventId ?? '');
    const viewport = this.viewport();
    for (const control of byId('subtopics').querySelectorAll('button')) {
      control.setAttribute('aria-pressed', String(Number(control.dataset.index) === this.target));
    }
    if (selected) {
      const rect = this.inspector.getBoundingClientRect();
      if (innerWidth <= 740) viewport.height = Math.max(48, rect.top - viewport.y - 16);
      else viewport.width = rect.left - viewport.x - 24;
      this.camera.fit(selected, viewport, 1.56, animate);
    } else if (this.target !== 'manual') {
      const frame = frames.find(f => f.segment.index === this.target);
      this.camera.fit(frame ?? this.bounds, viewport, frame ? 1.65 : 1, animate, entryScale);
    }
  }

  escape(back: () => void) {
    if (this.closeInspector()) return;
    if (this.escapeArmed && !byId('project-back').hidden) return back();
    this.fitTree();
    this.escapeArmed = true;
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
    if (this.replay) {
      this.replay.follow = false;
      this.renderInspector(id, 0);
      this.patchReplay();
      this.target = 'manual';
      return this.center(true);
    }
    const cluster = this.clusters.get(id);
    if (cluster && !cluster.expanded) {
      cluster.expanded = true;
      this.draw();
    } else if (!this.elements.has(id)) {
      for (let p = node.parent; p; p = p.parent) this.folded.delete(p.event.event_id);
      this.draw();
    }
    this.elements.get(id)!.classList.add('selected');
    this.renderInspector(id, 0);
    this.target = 'manual';
    this.center(true);
  };

  private renderInspector(id: string, scroll: number) {
    const node = this.tree.nodes.get(id)!;
    this.inspector.replaceChildren(archive(node, this.tree, this.inspect, () => this.closeInspector(),
      this.events, this.replay ? undefined : this.startReplay));
    this.inspector.dataset.eventId = id;
    this.inspector.dataset.tone = tone(node);
    this.inspector.hidden = false;
    this.inspector.scrollTop = scroll;
  }
}
