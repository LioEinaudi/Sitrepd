import type { View } from './camera.js';
import type { Box, layoutTree } from './layout.js';
import { deadEnd, projectTone, type layoutProject } from './project.js';
import { tone } from './tiles.js';
import { icon } from './ui.js';

const width = 172, height = 96, pad = 10;
const clamp = (n: number, max: number) => Math.min(max - 5, Math.max(5, n));

function setBox(rect: SVGRectElement, x: number, y: number, w: number, h: number) {
  rect.setAttribute('x', String(x));
  rect.setAttribute('y', String(y));
  rect.setAttribute('width', String(Math.max(1, w)));
  rect.setAttribute('height', String(Math.max(1, h)));
}

export class Minimap {
  private map = document.querySelector<SVGSVGElement>('#minimap')!;
  private scene = this.map.querySelector('g')!;
  private viewport = this.map.querySelector<SVGRectElement>('.map-viewport')!;
  private toggle = document.getElementById('minimap-toggle')!;
  private compact = matchMedia('(max-width: 639px)');
  private visible = !this.compact.matches;
  private view: View = { x: 0, y: 0, zoom: 1 };
  private scale = 1;
  private left = 0;
  private top = 0;

  constructor(private move: (x: number, y: number, animate: boolean) => void) {
    this.toggle.prepend(icon('map'));
    this.toggle.onclick = () => {
      this.visible = !this.visible;
      this.sync();
    };
    this.compact.onchange = () => {
      this.visible = !this.compact.matches;
      this.sync();
    };
    this.gestures();
    this.sync();
  }

  private sync() {
    const empty = !this.scene.hasChildNodes();
    this.toggle.toggleAttribute('disabled', empty);
    this.map.toggleAttribute('hidden', empty || !this.visible);
    this.toggle.setAttribute('aria-pressed', String(!empty && this.visible));
    this.update(this.view);
  }

  draw(scene: ReturnType<typeof layoutTree | typeof layoutProject>) {
    const { tiles, bounds } = scene;
    this.scene.replaceChildren();
    if (!tiles.size) return this.sync();
    this.scale = Math.min((width - 2 * pad) / bounds.width, (height - 2 * pad) / bounds.height);
    this.left = (width - bounds.width * this.scale) / 2;
    this.top = (height - bounds.height * this.scale) / 2 - bounds.y * this.scale;
    const drawRect = (box: Box, type: string) => {
      const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      rect.classList.add(type);
      rect.setAttribute('rx', type === 'map-frame' ? '3' : '1.5');
      setBox(rect, this.left + box.x * this.scale, this.top + box.y * this.scale,
        box.width * this.scale, box.height * this.scale);
      this.scene.append(rect);
      return rect;
    };
    if ('frames' in scene) for (const frame of scene.frames) drawRect(frame, 'map-frame');
    for (const box of tiles.values()) {
      const rect = drawRect(box, 'map-node');
      if ('node' in box) {
        rect.dataset.tone = tone(box.node);
        if (box.node.outcome) rect.dataset.outcome = box.node.outcome;
      } else {
        rect.dataset.tone = projectTone(box.task.status);
        if (deadEnd(box)) rect.dataset.outcome = 'dropped';
      }
    }
    this.sync();
  }

  // The scene only changes on layout. Camera frames move a single rectangle.
  update(view: View) {
    this.view = view;
    if (!this.visible) return;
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
