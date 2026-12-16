import type { StoredEvent } from '../src/protocol.js';

// Group by consecutive topics, independently of causal links and executor.
export interface Segment {
  index: number;
  name: string;
  start: string;
  end: string;
  nodes: TreeNode[];
  roots: TreeNode[];
}

export interface TreeNode {
  event: StoredEvent;
  segment: Segment;
  children: TreeNode[];
  parent?: TreeNode;
  closure?: StoredEvent;
  related?: boolean;
  outcome?: 'adopted' | 'dropped';
  latest: StoredEvent;
  unread: number;
  size: number;
}

export function buildTree(events: StoredEvent[], seen = 0) {
  const segments: Segment[] = [];
  const nodes = new Map<string, TreeNode>();
  const closed = new Set(events.filter(e => e.type === 'resolve').map(e => e.ref));
  const open = new Set<string>();
  let segment: Segment | undefined;
  let previous: StoredEvent | undefined;
  for (const event of events) {
    const name = event.subtopic ?? event.session ?? '默认主题';
    if (!segment || name !== segment.name) {
      segment = {
        index: segments.length, name, nodes: [], roots: [],
        start: event.received_at, end: event.received_at,
      };
      segments.push(segment);
    }
    segment.end = event.received_at;
    const node: TreeNode = {
      event, segment, children: [], latest: event, size: 1,
      outcome: event.type === 'resolve' ? event.outcome ?? 'adopted' : 'outcome' in event ? event.outcome : undefined,
      unread: Number(event.seq > seen),
    };

    // Explicit ancestry governs placement. A ref independently closes its target.
    if ('parent_id' in event && event.parent_id) node.parent = nodes.get(event.parent_id);
    if (event.type === 'resolve' || event.type === 'answer') {
      const target = nodes.get(event.ref);
      if (target) target.closure = event;
      node.parent ??= target;
      if (event.type === 'resolve') open.delete(event.ref);
    }
    if (event.type === 'problem') open.add(event.event_id);
    // The old format has no edges. Associate only an immediately adjacent
    // decision with one unambiguous, subsequently resolved problem.
    if (!node.parent && !event.subtopic && event.type === 'decision' && previous?.type === 'problem' &&
        open.size === 1 && closed.has(previous.event_id)) {
      node.parent = nodes.get(previous.event_id);
      node.related = true;
    }

    (node.parent?.children ?? segment.roots).push(node);
    segment.nodes.push(node);
    nodes.set(event.event_id, node);
    previous = event;
  }

  // A parent always precedes its descendants. Fold once in reverse sequence
  // order, including deep branches, without recursion or timestamp sorting.
  for (let i = events.length - 1; i >= 0; i--) {
    const node = nodes.get(events[i].event_id)!;
    const parent = node.parent;
    if (!parent) continue;
    parent.unread += node.unread;
    parent.size += node.size;
    if (node.latest.seq > parent.latest.seq) parent.latest = node.latest;
  }

  // An unmarked alternative ends when the same problem is resolved. Never
  // infer an outcome for an open problem, an unrelated task or a later report.
  const resolvedBy = new Map<TreeNode, number>();
  for (const node of nodes.values()) {
    const end = node.event.type === 'problem' ? node.closure?.seq : node.parent && resolvedBy.get(node.parent);
    if (!end) continue;
    resolvedBy.set(node, end);
    if (!node.outcome && !node.related && !node.children.length && node.event.seq < end &&
        (node.event.type === 'progress' || node.event.type === 'decision')) node.outcome = 'dropped';
  }
  return { segments, nodes };
}

export type EventTree = ReturnType<typeof buildTree>;

export function isBranch(node: TreeNode) {
  return node.children.length > 0 && (!node.parent || node.children.length > 1 || node.event.type === 'problem');
}

// Keep the same depth when moving between lanes, e.g. result → result.
export function parallel(node: TreeNode, offset: -1 | 1): TreeNode | undefined {
  let depth = 0;
  while (node.parent) {
    const siblings = node.parent.children;
    if (siblings.length > 1) {
      let other = siblings[siblings.indexOf(node) + offset];
      while (depth-- > 0 && other?.children.length) other = other.children[0];
      return other;
    }
    depth++;
    node = node.parent;
  }
}
