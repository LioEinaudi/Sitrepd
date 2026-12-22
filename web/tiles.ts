import type { StoredEvent } from './types.js';
import { t } from './i18n.js';
import { curve, type Box, type Edge, type Frame, type Tile } from './layout.js';
import { isBranch, type TreeNode } from './tree.js';
import { nodeKind, type Capsule, type NodeKind } from './projection.js';
import { branchDuration } from './timing.js';
import { button, el, icon, statuses, time, types } from './ui.js';

function place(element: HTMLElement, { x, y, width, height }: Box) {
  Object.assign(element.style, { left: x + 'px', top: y + 'px', width: width + 'px', height: height + 'px' });
  return element;
}

export function topicLabel(segment: Frame['segment']) {
  const root = segment.roots[0].event;
  return root.subtopic ?? root.session ?? t('默认阶段', 'Default stage');
}

export function frame({ segment, ...box }: Frame, year: boolean) {
  const label = topicLabel(segment);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const rect = document.createElementNS(svg.namespaceURI!, 'rect');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('viewBox', '0 0 ' + box.width + ' ' + box.height);
  rect.setAttribute('width', '100%');
  rect.setAttribute('height', '100%');
  rect.setAttribute('rx', '20');
  rect.setAttribute('stroke-dasharray', '7 7');
  rect.setAttribute('stroke-width', '1.4');
  rect.setAttribute('vector-effect', 'non-scaling-stroke');
  svg.append(rect);
  const title = el('b', '', label);
  title.title = label;
  const tag = el('div', 'stage-label line', title,
    el('span', 'range', time(segment.start, year), el('span', 'range-end', ' – ', time(segment.end, year))));
  const area = el('section', 'stage-frame', svg, tag);
  if (box.width < (year ? 600 : 410)) area.classList.add('slim');
  if (box.width < (year ? 225 : 170)) area.classList.add('single-date');
  if (year) area.classList.add('with-year');
  area.dataset.subtopic = label;
  area.setAttribute('aria-label', label);
  return place(area, box);
}

export function isMethodResult({ event, parent }: TreeNode) {
  return event.type === 'progress' && parent?.event.type === 'method';
}

export function tone(node: TreeNode) {
  const { event, closure, parent } = node;
  if (event.type === 'problem' && closure) return 'closed';
  if (event.type === 'progress' && parent && !isMethodResult(node)) return 'attempt';
  if (event.type === 'finish') return event.result;
  return event.type;
}

const symbols = {
  start: 'start', progress: 'pulse', attempt: 'attempt', decision: 'diamond', method: 'wrench',
  closed: 'check', problem: 'issue', resolve: 'tick', done: 'tick', failed: 'close',
  ask: 'ask', answer: 'check', cancelled: 'minus',
} as const;

export function edge(link: Edge) {
  const { from, to, kind } = link;
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.dataset.from = from.id;
  path.dataset.to = to.id;
  path.classList.add(kind);
  if (from.node.segment !== to.node.segment) path.classList.add('cross');
  const branch = kind === 'fork' || kind === 'step';
  const source = from.node.event.type;
  if (source === 'method' || to.node.event.type === 'method' ||
      (branch && (source === 'problem' || source === 'decision' || to.node.outcome))) {
    path.classList.add('troubleshooting');
  }
  if (branch && source === 'problem' && !from.node.closure) path.classList.add('fault');
  if (!to.junction) path.setAttribute('marker-end', kind === 'merge' ? 'url(#return-arrow)' : 'url(#arrow)');
  path.setAttribute('d', curve(link));
  return path;
}

// Keep excerpts tied to the report. Numerical badges use literal runs in
// evidence or text; never calculate a result from an earlier measurement.
function caption(e: StoredEvent) {
  const text = e.text.trim().replace(/^尝试方案[一二三四五六七八九十\d]+[：:]\s*/, '');
  const [first] = text.split(/[，。；\n]/);
  const title = e.type === 'method' ? e.text.trim() : first || text;
  const proof = (e.type === 'resolve' || e.type === 'finish' && e.result === 'done') && e.evidence;
  const metric = (source: string) => source.match(/(?:[+-]?\d+(?:\.\d+)?\s*(?:ms\b|%|秒)|\d+\/\d+)/g);
  let badge: string | undefined;
  if (proof) {
    const values = metric(proof);
    badge = values?.find(v => v.includes('%')) ?? values?.[0] ?? t('有依据', 'Evidence');
  } else if (e.type === 'progress') {
    const value = metric(text)?.at(-1);
    if (value && !title.includes(value)) badge = value;
  }
  // Preserve complete numbers even in the short caption.
  const chars = Array.from(first || text);
  let end = 10;
  while (/[\d.]/.test(chars[end - 1]) && /[\d.%]/.test(chars[end])) end++;
  return { title, badge, proof, short: chars.slice(0, end).join('') };
}

export function kindLabel(kind: NodeKind) {
  switch (kind) {
    case 'progress': return t('进展', 'Progress');
    case 'attempt': return t('尝试', 'Attempt');
    case 'result': return t('结果', 'Result');
    case 'problem': return t('问题', 'Problem');
    case 'resolve': return t('修复', 'Resolution');
    default: return types[kind];
  }
}

export function kind(node: TreeNode) {
  const { event, closure } = node;
  switch (event.type) {
    case 'progress': return kindLabel(nodeKind(node));
    case 'problem': return closure ? t('已闭环', 'Resolved') : t('排障中', 'Issue');
    case 'finish': return event.result === 'done' ? t('完成', 'Done') : statuses[event.result];
    case 'ask': return closure ? t('已答复', 'Answered') : t('提问', 'Question');
    default: return types[event.type];
  }
}

export function outcomeTag(node: TreeNode, compact = false) {
  if (!node.outcome) return;
  const adopted = node.outcome === 'adopted';
  const text = adopted ? t(compact ? '采纳' : '已采纳', 'Adopted') : t(compact ? '舍弃' : '已舍弃', 'Dropped');
  const tag = el('span', 'outcome ' + node.outcome, (adopted ? '✓ ' : '✕ ') + text);
  tag.dataset.outcome = node.outcome;
  return tag;
}

export function agentTag(event: StoredEvent) {
  if (!('subagent' in event) || !event.subagent) return;
  const tag = el('span', 'line subagent', icon('robot'), el('span', '', event.subagent));
  tag.title = 'Sub-Agent · ' + event.subagent;
  return tag;
}

function clusterButton(cluster: Capsule, toggle: (id: string) => void) {
  const { id, members, firstSeq, lastSeq, latestTitle, count, unread, expanded } = cluster;
  const action = expanded ? t('收起', 'Collapse') : t('展开', 'Expand');
  const updates = t(`${count} 条细节`, `${count} details`);
  const range = `#${firstSeq}–#${lastSeq}`;
  const label = action + ' ' + updates + ' · ' + range +
    (unread ? t(` · ${unread} 条未读`, ` · ${unread} unread`) : '') + ' · ' + latestTitle;
  const caption = expanded
    ? el('span', 'line', icon('collapse'), action)
    : el('span', 'line', icon('stack'), '+' + updates);
  const control = button('cluster-toggle', label, () => toggle(id), caption);
  if (!expanded) control.append(
    el('span', 'cluster-title', latestTitle),
    el('span', 'line cluster-range mono', el('span', 'excerpt', range),
      unread > 0 && el('span', 'unread', String(unread))));
  control.title = label;
  control.dataset.first = members[0].event.event_id;
  control.dataset.count = String(count);
  control.setAttribute('aria-expanded', String(expanded));
  return control;
}

export function tile(box: Tile, seen: number, folded: boolean, year: boolean,
    inspect: (id: string) => void, toggle?: (id: string) => void, cluster?: Capsule, replay = false) {
  const { node } = box;
  const { event: e } = node;
  if (toggle && cluster && !cluster.expanded) {
    const card = el('article', 'cluster', clusterButton(cluster, toggle));
    card.dataset.capsuleId = cluster.id;
    if (cluster.hasDecision) card.classList.add('has-decision');
    return place(card, box);
  }
  const unread = folded ? node.unread : Number(e.seq > seen);
  const { title, short, badge, proof } = caption(e);
  const type = kind(node);
  const full = `#${e.seq} ${type} · ${e.text}`;
  const color = tone(node);
  const duration = branchDuration(node);
  const agent = agentTag(e);
  const outcome = outcomeTag(node);
  const head = el('span', 'line node-head', el('span', 'point', icon(symbols[color])),
    el('span', 'seq', '#' + e.seq), time(e.received_at, year), unread > 0 && el('i', 'unread-dot'));
  // Preserve the distinguishing technique even at distant zoom.
  const preview = e.type === 'method' || (e.type === 'progress' && !node.parent && !e.subagent) ? title : short;
  const body = el('span', 'node-body',
    (agent || duration) && el('span', 'line node-context', agent, duration && el('span', 'duration mono', '⏱ ' + duration)),
    el('span', 'node-title', title), el('span', 'node-short', preview));
  const foot = el('span', 'line node-foot', el('span', 'type', type), outcome,
    !outcome && badge && el('span', 'line metric mono' + (proof ? ' verified' : ''), proof && icon('tick'), badge));
  const accessible = [full, agent?.textContent, outcome?.textContent].filter(Boolean).join(' · ');
  const open = button('node-open', accessible, () => inspect(e.event_id), head, body, foot);
  const card = el('article', 'node', open);
  card.dataset.eventId = e.event_id;
  card.dataset.type = e.type;
  card.dataset.tone = color;
  if (isMethodResult(node)) card.classList.add('method-result');
  if (year) card.classList.add('with-year');
  if (node.outcome) card.dataset.outcome = node.outcome;
  if ('subagent' in e && e.subagent) card.dataset.subagent = e.subagent;
  card.title = accessible;
  if (toggle && cluster?.members[0] === node) card.append(clusterButton(cluster, toggle));
  if (toggle && !replay && isBranch(node)) {
    const action = (folded ? t('展开分支', 'Expand branch') : t('收起分支', 'Collapse branch')) + ' #' + e.seq;
    const n = node.children.length;
    const count = n + (e.type === 'problem' ? t(' 个方案', n === 1 ? ' option' : ' options') : t(' 条路径', n === 1 ? ' lane' : ' lanes'));
    const fold = button('branch-toggle', action + t('，', ', ') + count, () => toggle(e.event_id),
      el('span', '', count), icon(folded ? 'right' : 'down'));
    fold.setAttribute('aria-expanded', String(!folded));
    fold.title = action + (node.unread ? ' · ' + node.unread + t(' 个未读', ' unread') : '');
    card.append(fold);
  }
  return place(card, box);
}
