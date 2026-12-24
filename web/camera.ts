import type { Box } from './layout.js';

export type View = { x: number; y: number; zoom: number };
type Point = { x: number; y: number };
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

export class Camera {
  private floor = .22;
  private limit(zoom: number, current = this.floor) {
    // A collapse may raise the floor above a manually preserved zoom.
    return Math.min(2.2, Math.max(Math.min(current, this.floor), zoom));
  }

  setCompositeFit(scale?: number) {
    this.floor = scale === undefined ? .22 : Math.min(.22, Math.max(.05, scale));
  }

  get current() { return this.view; }
  get reducedMotion() { return this.reduced.matches; }

  private view: View = { x: 0, y: 0, zoom: 1 };
  private frame = 0;
  private target?: View;
  private reduced = matchMedia('(prefers-reduced-motion: reduce)');
  private stage = document.getElementById('canvas-stage')!;
  private world = document.getElementById('canvas-world')!;
  private frames = document.getElementById('frames')!;
  private output = document.getElementById('zoom-value')!;

  constructor(private manual: () => void, blank: () => void, fit: () => void,
      private onView: (view: View) => void) {
    this.stage.addEventListener('wheel', event => {
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? innerHeight : 1;
      this.zoomAt(event.clientX, event.clientY, Math.exp(-event.deltaY * unit * (event.ctrlKey ? .009 : .0018)));
    }, { passive: false });
    this.stage.ondblclick = event => {
      if (!(event.target as Element).closest('.node, .cluster, .project-node, #project-headers, .project-slot-action')) fit();
    };
    this.gestures(blank);
    const step = (factor: number) => this.zoomAt(innerWidth / 2, innerHeight / 2, factor);
    document.getElementById('zoom-in')!.onclick = () => step(1.24);
    document.getElementById('zoom-out')!.onclick = () => step(1 / 1.24);
    this.output.onclick = () => step(1 / (this.target ?? this.view).zoom);
  }

  private paint(view: View) {
    this.view = view;
    const { x, y, zoom } = view;
    this.world.style.transform = `translate(${x}px, ${y}px) scale(${zoom})`;
    this.frames.style.setProperty('--frame-scale', String(zoom));
    // Subdivide the lattice at low magnification so the grid stays legible.
    let pitch = 24 * zoom;
    while (pitch < 15) pitch *= 2;
    this.stage.style.backgroundSize = `${pitch}px ${pitch}px`;
    this.stage.style.backgroundPosition = `${x % pitch - pitch / 2}px ${y % pitch - pitch / 2}px`;
    const lod = zoom < .55 ? 'far' : zoom <= 1.25 ? 'mid' : 'near';
    if (this.stage.dataset.lod !== lod) this.stage.dataset.lod = lod;
    this.stage.dataset.zoom = String(zoom);
    const percent = Math.round(zoom * 100) + '%';
    if (percent !== this.output.textContent) this.output.textContent = percent;
    this.onView(view);
  }

  visibleArea(pad: number): Box {
    const { x, y, zoom } = this.view;
    return { x: -x / zoom - pad, y: -y / zoom - pad,
      width: innerWidth / zoom + 2 * pad, height: innerHeight / zoom + 2 * pad };
  }

  // Follow only at the edge of the safe area. Never change the reader's zoom.
  ensureVisible(box: Box, viewport: Box, center = false, animate = false) {
    const { x, y, zoom } = this.view;
    function adjust(start: number, length: number, min: number, span: number) {
      const margin = Math.min(56, span * .12);
      if (center || length + 2 * margin >= span) return min + (span - length) / 2 - start;
      return Math.max(0, min + margin - start) + Math.min(0, min + span - margin - start - length);
    }
    const dx = adjust(x + box.x * zoom, box.width * zoom, viewport.x, viewport.width);
    const dy = adjust(y + box.y * zoom, box.height * zoom, viewport.y, viewport.height);
    this.stop();
    if (dx || dy) this.flyTo(x + dx, y + dy, zoom, animate);
  }

  stop() {
    cancelAnimationFrame(this.frame);
    this.target = undefined;
    delete this.stage.dataset.moving;
  }

  hold() {
    this.stop();
    this.manual();
  }

  flyTo(x: number, y: number, zoom: number, animate = true) {
    this.stop();
    // Panning can outlive the composite layout that set the current zoom.
    const next = { x, y, zoom };
    if (!animate || this.reduced.matches) return this.paint(next);
    const start = performance.now();
    const prev = this.view;
    this.target = next;
    this.stage.dataset.moving = 'true';
    const advance = (time: number) => {
      const t = Math.max(0, (time - start) / 240);
      if (t >= 1) {
        this.stop();
        this.paint(next);
        return;
      }
      const ease = 1 - (1 - t) ** 3;
      this.paint({
        x: prev.x + (x - prev.x) * ease, y: prev.y + (y - prev.y) * ease,
        zoom: prev.zoom + (next.zoom - prev.zoom) * ease,
      });
      this.frame = requestAnimationFrame(advance);
    };
    this.frame = requestAnimationFrame(advance);
  }

  fit(box: Box, viewport: Box, maxZoom: number, animate = true, entryScale?: number) {
    const zoom = this.limit(Math.min(viewport.width / box.width, viewport.height / box.height, maxZoom));
    const move = (z: number, smooth: boolean) => this.flyTo(
      viewport.x + viewport.width / 2 - (box.x + box.width / 2) * z,
      viewport.y + viewport.height / 2 - (box.y + box.height / 2) * z, z, smooth);
    // On level changes the new scene has its own origin and dimensions.
    if (entryScale && !this.reduced.matches) move(this.limit(zoom * entryScale), false);
    move(zoom, animate);
  }

  focusBox(box: Box, viewport: Box, animate = true, entryScale?: number) {
    const move = (z: number, smooth: boolean) => {
      const x = viewport.x + Math.max(0, (viewport.width - box.width * z) / 2) - box.x * z;
      const y = viewport.y + Math.max(0, (viewport.height - box.height * z) / 2) - box.y * z;
      this.flyTo(x, y, z, smooth);
    };
    if (animate && entryScale && !this.reduced.matches) move(this.limit(entryScale), false);
    move(1, animate);
  }

  centerAt(x: number, y: number, animate: boolean) {
    this.manual();
    const { zoom } = this.view;
    this.flyTo(innerWidth / 2 - x * zoom, innerHeight / 2 - y * zoom, zoom, animate);
  }

  private zoomAt(x: number, y: number, factor: number) {
    this.manual();
    const view = this.target ?? this.view;
    const zoom = this.limit(view.zoom * factor, view.zoom);
    const ratio = zoom / view.zoom;
    this.flyTo(x - (x - view.x) * ratio, y - (y - view.y) * ratio, zoom);
  }

  private gestures(blank: () => void) {
    const points = new Map<number, Point>();
    let dragging = false;
    let suppressClick = false;
    const stage = this.stage;
    stage.onpointerdown = e => {
      if (e.button !== 0) return;
      suppressClick = false;
      if ((e.target as Element).closest('#project-headers, .project-slot-action')) return;
      const target = (e.target as Element).closest('button') ?? stage;
      target.setPointerCapture(e.pointerId);
      points.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (points.size > 1) dragging = true;
    };
    stage.onpointermove = e => {
      const start = points.get(e.pointerId);
      if (!start) return;
      const now = { x: e.clientX, y: e.clientY };
      if (!dragging && distance(start, now) < 4) return;
      dragging = true;
      stage.classList.add('dragging');
      this.hold();
      const { x, y, zoom } = this.view;
      const other = [...points.values()].find(p => p !== start);
      if (other) {
        // Pin the other fingertip while the moving pointer changes scale.
        const z = this.limit(zoom * distance(other, now) / Math.max(1, distance(other, start)), zoom);
        this.paint({ x: other.x - (other.x - x) * z / zoom, y: other.y - (other.y - y) * z / zoom, zoom: z });
      } else this.paint({ x: x + now.x - start.x, y: y + now.y - start.y, zoom });
      points.set(e.pointerId, now);
    };
    stage.onlostpointercapture = e => {
      if (!points.delete(e.pointerId) || points.size) return;
      stage.classList.remove('dragging');
      dragging = false;
    };
    stage.onpointerup = e => {
      if (!points.has(e.pointerId)) return;
      suppressClick = dragging;
      if (!dragging && e.target === stage) blank();
    };
    // A captured pointer can finish a pan over the very button it started on.
    stage.addEventListener('click', e => {
      if (suppressClick && e.detail) e.stopPropagation();
    }, true);
  }
}
