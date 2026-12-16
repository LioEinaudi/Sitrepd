import { archive } from './archive.js';
import { Camera } from './camera.js';
import { layoutTree, type Box } from './layout.js';
import { Minimap } from './minimap.js';
import { edge, frame, tile, tone, topicLabel } from './tiles.js';
import { setupTopicRail } from './topic-rail.js';
import { buildTree, parallel } from './tree.js';
import { button, type Detail } from './ui.js';

const narrow = matchMedia('(max-width: 560px)');
const byId = (id: string) => document.getElementById(id)!;

export class TreeCanvas {
  private tree = buildTree([]);
  private folded = new Set<string>();
  private scene = layoutTree(this.tree);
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
      if (this.target !== 'manual') {
        this.target = 'manual';
        byId('subtopics').querySelector('[aria-pressed=true]')?.setAttribute('aria-pressed', 'false');
      }
    },
      () => { dismiss(); this.closeInspector(); }, () => this.fitTree(), view => this.minimap.update(view));
    byId('fit').onclick = () => this.fitTree();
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
    window.addEventListener('resize', () => {
      this.draw();
      this.center(false);
    });
  }

  show(task: Detail | undefined, read: number, reset = false) {
    if (reset) {
      this.folded.clear();
      this.target = 'all';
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
    this.center(false);
  }

  relocalize() {
    const id = this.inspector.dataset.eventId;
    this.draw();
    if (id) this.renderInspector(id, this.inspector.scrollTop);
  }

  private draw() {
    this.scene = layoutTree(this.tree, this.folded, narrow.matches);
    const { frames, tiles, edges, bounds } = this.scene;
    this.minimap.draw(this.scene);
    byId('frames').replaceChildren(...frames.map(f => frame(f, this.year)));
    const svg = byId('canvas-edges');
    svg.setAttribute('width', String(bounds.width));
    svg.setAttribute('height', String(bounds.height));
    byId('links').replaceChildren(...edges.map(edge));
    this.elements.clear();
    const nodes = document.createDocumentFragment();
    for (const [id, box] of tiles) {
      const card = tile(box, this.read, this.folded.has(id), this.year, this.inspect, this.toggle);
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

  private toggle = (id: string) => {
    if (this.folded.has(id)) this.folded.delete(id);
    else this.folded.add(id);
    this.closeInspector();
    this.draw();
    this.fitTree();
  };

  private center(animate: boolean) {
    const { bounds, frames, tiles } = this.scene;
    if (!tiles.size) return;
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
      if (matchMedia('(max-width: 740px)').matches) viewport.height = Math.max(48, rect.top - viewport.y - 16);
      else viewport.width = rect.left - viewport.x - 24;
      this.camera.fit(selected, viewport, 1.56, animate);
    } else if (this.target !== 'manual') {
      const frame = frames.find(f => f.segment.index === this.target);
      this.camera.fit(frame ?? bounds, viewport, frame ? 1.65 : 1, animate);
    }
  }

  fitTree() {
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
    this.dismiss();
    this.closeInspector();
    if (!this.elements.has(id)) {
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
