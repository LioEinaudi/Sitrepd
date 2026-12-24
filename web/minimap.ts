import type { View } from './camera.js';
import type { Box, layoutTree } from './layout.js';
import type { CanvasSettings } from './preferences.js';
import { deadEnd, projectTone, type ProjectLayout } from './project.js';
import { tone } from './tiles.js';
import { icon } from './ui.js';

const width = 172, height = 96, pad = 10;
const clamp = (n: number, max: number) => Math.min(max - 5, Math.max(5, n));

type MinimapMode = CanvasSettings['minimapMode'];

export function minimapVisible(mode: MinimapMode, compact: boolean, manualOverride?: boolean) {
  return manualOverride ?? (mode === 'always' || (mode === 'auto' && !compact));
}

function setBox(rect: SVGRectElement, x: number, y: number, w: number, h: number) {
  function set(name: string, value: number) {
    const rounded = String(Math.round(value * 100) / 100);
    if (rect.getAttribute(name) !== rounded) rect.setAttribute(name, rounded);
  }
  set('x', x);
  set('y', y);
  set('width', Math.max(1, w));
  set('height', Math.max(1, h));
}

export class Minimap {
  private map = document.querySelector<SVGSVGElement>('#minimap')!;
  private scene = this.map.querySelector('g')!;
  private viewport = this.map.querySelector<SVGRectElement>('.map-viewport')!;
  private toggle = document.getElementById('minimap-toggle')!;
  private compact = matchMedia('(max-width: 639px)');
  private mode: MinimapMode = 'auto';
  private manualOverride?: boolean;
  private view: View = { x: 0, y: 0, zoom: 1 };
  private scale = 1;
  private left = 0;
  private top = 0;

  constructor(private move: (x: number, y: number, animate: boolean) => void) {
    this.toggle.prepend(icon('map'));
    this.toggle.onclick = () => {
      this.manualOverride = !this.effectiveVisible();
      this.sync();
    };
    this.compact.onchange = () => {
      if (this.mode === 'auto') this.setMode('auto', true);
    };
    this.gestures();
    this.sync();
  }

  setMode(mode: MinimapMode, clearOverride = false) {
    if (mode === this.mode && !clearOverride) return;
    this.mode = mode;
    this.manualOverride = undefined;
    this.sync();
  }

  private effectiveVisible() {
    return minimapVisible(this.mode, this.compact.matches, this.manualOverride);
  }

  private sync() {
    const empty = !this.scene.hasChildNodes();
    const visible = !empty && this.effectiveVisible();
    this.toggle.toggleAttribute('disabled', empty);
    this.map.toggleAttribute('hidden', !visible);
    this.toggle.setAttribute('aria-pressed', String(visible));
    this.update(this.view);
  }

  private markers = new Map<string, SVGRectElement>();

  clear() {
    this.markers.clear();
    this.scene.replaceChildren();
    this.left = this.top = 0;
    this.scale = 1;
    this.sync();
  }

  replay({ tiles, frames, bounds }: ReturnType<typeof layoutTree>) {
    if (!tiles.size || !bounds.width || !bounds.height) return this.clear();
    this.scale = Math.min((width - 2 * pad) / bounds.width, (height - 2 * pad) / bounds.height);
    this.left = (width - bounds.width * this.scale) / 2 - bounds.x * this.scale;
    this.top = (height - bounds.height * this.scale) / 2 - bounds.y * this.scale;
    // Keep one representative per subpixel cell in dense histories. Power-of-two
    // cells keep the same representatives as the prefix grows between levels.
    const cell = tiles.size > 400 ? 2 ** Math.ceil(Math.log2(3 / this.scale)) : 0;
    const occupied = new Set<number>();
    const active = new Set<string>();
    const show = (box: Box, key: string, layer: string) => {
      if (cell) {
        const index = Math.floor(box.x / cell) * 128 + Math.floor(box.y / cell);
        if (occupied.has(index)) return;
        occupied.add(index);
      }
      active.add(key);
      let rect = this.markers.get(key);
      if (!rect) {
        rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        rect.classList.add(layer);
        rect.setAttribute('rx', layer === 'map-frame' ? '3' : '1.5');
        if (layer === 'map-frame') this.scene.prepend(rect);
        else {
          rect.dataset.eventId = key;
          this.scene.append(rect);
        }
        this.markers.set(key, rect);
      }
      setBox(rect, this.left + box.x * this.scale, this.top + box.y * this.scale,
        box.width * this.scale, box.height * this.scale);
      return rect;
    };
    for (const box of frames) show(box, '#' + box.segment.index, 'map-frame');
    occupied.clear();
    for (const [id, box] of tiles) {
      const rect = show(box, id, 'map-node');
      if (!rect) continue;
      const color = tone(box.node);
      if (rect.dataset.tone !== color) rect.dataset.tone = color;
      if (rect.dataset.outcome !== box.node.outcome) {
        if (box.node.outcome) rect.dataset.outcome = box.node.outcome;
        else delete rect.dataset.outcome;
      }
    }
    for (const [key, rect] of this.markers) {
      if (active.has(key)) continue;
      rect.remove();
      this.markers.delete(key);
    }
    this.sync();
  }

  draw(scene: ReturnType<typeof layoutTree> | ProjectLayout,
      views?: ReadonlyMap<string, { scene: ReturnType<typeof layoutTree> }>) {
    const { tiles, bounds } = scene;
    const slots = 'slots' in scene ? scene.slots : undefined;
    this.clear();
    if (!tiles.size) return;
    this.scale = Math.min((width - 2 * pad) / bounds.width, (height - 2 * pad) / bounds.height);
    this.left = (width - bounds.width * this.scale) / 2 - bounds.x * this.scale;
    this.top = (height - bounds.height * this.scale) / 2 - bounds.y * this.scale;
    const drawRect = (box: Box, type: string, origin = { x: 0, y: 0 }) => {
      const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      rect.classList.add(type);
      rect.setAttribute('rx', type === 'map-frame' ? '3' : '1.5');
      setBox(rect, this.left + (box.x + origin.x) * this.scale, this.top + (box.y + origin.y) * this.scale,
        box.width * this.scale, box.height * this.scale);
      this.scene.append(rect);
      return rect;
    };
    if ('frames' in scene) for (const frame of scene.frames) drawRect(frame, 'map-frame');
    for (const box of tiles.values()) {
      if ('node' in box) {
        const rect = drawRect(box, 'map-node');
        rect.dataset.tone = tone(box.node);
        if (box.node.outcome) rect.dataset.outcome = box.node.outcome;
      } else {
        const rect = drawRect(box, slots?.has(box.task.task_id) ? 'map-slot' : 'map-node');
        rect.dataset.taskId = box.task.task_id;
        rect.dataset.tone = projectTone(box.task.status);
        if (deadEnd(box)) rect.dataset.outcome = 'dropped';
      }
    }
    if (slots && views) for (const [id, slot] of slots) {
      const inner = views.get(id)!.scene;
      for (const frame of inner.frames) drawRect(frame, 'map-frame', slot.origin).dataset.taskId = id;
      for (const box of inner.tiles.values()) {
        const rect = drawRect(box, 'map-node', slot.origin);
        rect.dataset.taskId = id;
        rect.dataset.tone = tone(box.node);
        if (box.node.outcome) rect.dataset.outcome = box.node.outcome;
      }
    }
    this.sync();
  }

  // The scene only changes on layout. Camera frames move a single rectangle.
  update(view: View) {
    this.view = view;
    if (!this.effectiveVisible() || !this.scene.hasChildNodes()) return;
    const ratio = this.scale / view.zoom;
    const x = this.left - view.x * ratio, y = this.top - view.y * ratio;
    const left = clamp(x, width), top = clamp(y, height);
    setBox(this.viewport, left, top, clamp(x + innerWidth * ratio, width) - left,
      clamp(y + innerHeight * ratio, height) - top);
  }

  private gestures() {
    const map = this.map;
    // Invert the SVG viewBox first, then invert the world-to-map transform.
    const point = (e: PointerEvent) => {
      const local = new DOMPoint(e.clientX, e.clientY).matrixTransform(map.getScreenCTM()!.inverse());
      return { x: (local.x - this.left) / this.scale, y: (local.y - this.top) / this.scale };
    };
    let drag: { id: number; x: number; y: number; dx: number; dy: number; moved: boolean } | undefined;
    map.onpointerdown = e => {
      if (e.button !== 0 || drag) return;
      const p = point(e);
      const { x, y, zoom } = this.view;
      const inside = e.target === this.viewport;
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false,
        dx: inside ? (innerWidth / 2 - x) / zoom - p.x : 0,
        dy: inside ? (innerHeight / 2 - y) / zoom - p.y : 0 };
      map.setPointerCapture(e.pointerId);
    };
    map.onpointermove = e => {
      if (!drag || e.pointerId !== drag.id) return;
      if (!drag.moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 2) return;
      drag.moved = true;
      const p = point(e);
      this.move(p.x + drag.dx, p.y + drag.dy, false);
    };
    map.onpointerup = e => {
      if (!drag || e.pointerId !== drag.id || drag.moved) return;
      const p = point(e);
      this.move(p.x, p.y, true);
    };
    map.onlostpointercapture = e => { if (drag?.id === e.pointerId) drag = undefined; };
  }
}
