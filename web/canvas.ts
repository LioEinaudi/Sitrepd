import { archive } from './archive.js';
import { Camera } from './camera.js';
import { layoutTree, type Box } from './layout.js';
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
      this.escapeArmed = false;
      if (this.target !== 'manual') {
        this.target = 'manual';
        byId('subtopics').querySelector('[aria-pressed=true]')?.setAttribute('aria-pressed', 'false');
      }
    },
      () => { dismiss(); this.closeInspector(); }, () => this.fitTree(), view => this.minimap.update(view));
    byId('fit').onclick = () => this.fitTree();
    for (const option of byId('view-mode').querySelectorAll('button')) {
      option.onclick = () => {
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
      this.draw();
      this.center(false);
    };
    window.addEventListener('resize', redraw);
    narrow.addEventListener('change', redraw);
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
    const subtopics = byId('subtopics');
    subtopics.hidden = !frames.length;
    subtopics.replaceChildren(...frames.map(({ segment }) => {
      const label = topicLabel(segment);
      const control = button('subtopic-go', label, () => {
        this.escapeArmed = false;
        this.dismiss();
        this.closeInspector();
        this.target = segment.index;
        this.center(true);
      }, label);
      control.title = label;
      control.dataset.subtopic = label;
      control.setAttribute('aria-pressed', String(this.target === segment.index));
      return control;
    }));
    this.refreshRail();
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

  private center(animate: boolean, entryScale?: number) {
    const { frames, tiles } = this.scene;
    if (!this.bounds.width) return;
    const selected = tiles.get(this.inspector.dataset.eventId ?? '');
    const viewport: Box = {
      x: innerWidth < 640 ? 8 : 44, y: innerWidth < 760 ? 110 : 82, width: 0, height: 0,
    };
    viewport.width = innerWidth - 2 * viewport.x;
    viewport.height = Math.max(70, innerHeight - viewport.y - 82);
    for (const [i, control] of Array.from(byId('subtopics').children).entries()) {
      control.setAttribute('aria-pressed', String(frames[i].segment.index === this.target));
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
    const node = this.tree.nodes.get(id);
    if (!node) return;
    this.escapeArmed = false;
    this.dismiss();
    this.closeInspector();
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
    this.inspector.replaceChildren(archive(node, this.tree, this.inspect, () => this.closeInspector()));
    this.inspector.dataset.eventId = id;
    this.inspector.dataset.tone = tone(node);
    this.inspector.hidden = false;
    this.inspector.scrollTop = scroll;
  }
}
