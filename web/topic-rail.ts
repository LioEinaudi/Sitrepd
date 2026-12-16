import { t } from './i18n.js';

// The scrolling element contains only actual topic buttons. Keep its paging
// controls outside it, so scrolling never moves the arrows out of reach.
export function setupTopicRail() {
  const rail = document.getElementById('topic-rail')!;
  const strip = document.getElementById('subtopics')!;
  const prev = document.querySelector<HTMLButtonElement>('#topic-prev')!;
  const next = document.querySelector<HTMLButtonElement>('#topic-next')!;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');

  function update() {
    if (!strip.clientWidth) return;
    // Compare with the width available *without* arrows to avoid keeping
    // them visible just because they themselves take up space.
    const available = strip.clientWidth + prev.offsetWidth + next.offsetWidth;
    prev.hidden = next.hidden = strip.scrollWidth <= available + 1;
    prev.disabled = strip.scrollLeft <= 1;
    next.disabled = strip.scrollLeft + strip.clientWidth >= strip.scrollWidth - 1;
  }
  function page(direction: number) {
    strip.scrollBy({ left: direction * strip.clientWidth * .82, behavior: reduce.matches ? 'instant' : 'smooth' });
  }
  prev.onclick = () => page(-1);
  next.onclick = () => page(1);
  strip.addEventListener('scroll', update, { passive: true });
  const resize = new ResizeObserver(update);
  resize.observe(rail);
  resize.observe(strip);
  function wheel(e: WheelEvent) {
    e.preventDefault();
    e.stopPropagation();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? strip.clientWidth : 1;
    strip.scrollLeft += (e.deltaX + e.deltaY) * unit;
  }
  for (const target of [strip, prev, next]) target.addEventListener('wheel', wheel, { passive: false });

  // Touch and trackpad panning remain native. Capture on the original
  // button so a click below the mouse drag threshold still selects it.
  let drag: { id: number; x: number; left: number } | undefined;
  let moved = false;
  strip.addEventListener('pointerdown', e => {
    moved = false;
    if (e.pointerType !== 'mouse' || e.button !== 0 || prev.hidden) return;
    drag = { id: e.pointerId, x: e.clientX, left: strip.scrollLeft };
    (e.target as Element).setPointerCapture(e.pointerId);
  });
  strip.addEventListener('pointermove', e => {
    if (!drag || drag.id !== e.pointerId) return;
    const delta = e.clientX - drag.x;
    if (!moved && Math.abs(delta) < 4) return;
    moved = true;
    strip.classList.add('dragging');
    strip.scrollLeft = drag.left - delta;
  });
  strip.addEventListener('lostpointercapture', () => {
    drag = undefined;
    strip.classList.remove('dragging');
  });
  strip.addEventListener('click', e => {
    if (moved && e.detail) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);

  return function refresh() {
    prev.title = t('向左滚动子主题', 'Scroll topics left');
    next.title = t('向右滚动子主题', 'Scroll topics right');
    for (const b of [prev, next]) b.setAttribute('aria-label', b.title);
    update();
  };
}
