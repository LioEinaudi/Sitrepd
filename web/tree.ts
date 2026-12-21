import type { StoredEvent } from './types.js';

// Consecutive spine topics form frames. Later branch reports stay with
// their root without changing the active topic on the spine.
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
  let previous: StoredEvent | undefined;
  for (const event of events) {
    // Explicit ancestry governs placement. A ref independently closes its target.
    let parent = 'parent_id' in event && event.parent_id ? nodes.get(event.parent_id) : undefined;
    if (event.type === 'resolve' || event.type === 'answer') {
      const target = nodes.get(event.ref);
      if (target) target.closure = event;
      parent ??= target;
      if (event.type === 'resolve') open.delete(event.ref);
    }
    if (event.type === 'problem') open.add(event.event_id);
    const isSubagent = 'subagent' in event && !!event.subagent;
    let segment = parent?.segment ?? segments.at(-1);
    const name = (isSubagent ? segment?.name : event.subtopic ?? event.session) ?? '默认阶段';
    if (!segment || (!parent && name !== segment.name)) {
      segment = {
        index: segments.length, name, nodes: [], roots: [],
        start: event.received_at, end: event.received_at,
      };
      segments.push(segment);
    }

    // Infer legacy links only within the chosen segment. A later resolve
    // must never collapse a stage or move a decision to an earlier branch.
    let related = false;
    if (!parent && !isSubagent && !event.subtopic && event.type === 'decision' && previous?.type === 'problem' &&
        (!event.session || event.session === previous.session) && open.size === 1 && closed.has(previous.event_id)) {
      const problem = nodes.get(previous.event_id);
      if (problem?.segment === segment) {
        parent = problem;
        related = true;
      }
    }
    segment.end = event.received_at;
    const node: TreeNode = {
      event, segment, parent, related, children: [], latest: event, size: 1,
      outcome: event.type === 'resolve' ? event.outcome ?? 'adopted' : 'outcome' in event ? event.outcome : undefined,
      unread: Number(event.seq > seen),
    };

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
        (node.event.type === 'progress' || node.event.type === 'decision' || node.event.type === 'method')) node.outcome = 'dropped';
  }
  return { segments, nodes };
}

export type EventTree = ReturnType<typeof buildTree>;

export type ProgressCluster = { first: string; latestTitle: string; count: number; unread: number; expanded: boolean };

// Inspect the complete tree, even when some branches are folded. A late child
// can turn an earlier update into a dispatch point and split an existing run.
export function progressClusters(tree: EventTree, previous?: ReadonlyMap<string, ProgressCluster>) {
  const clusters = new Map<string, ProgressCluster>();
  const run: TreeNode[] = [];
  let previousTitle = '';
  function flush() {
    if (run.length >= 3) {
      const cluster = {
        first: run[0].event.event_id,
        latestTitle: run.at(-1)!.event.text,
        count: run.length,
        unread: run.reduce((sum, n) => sum + n.unread, 0),
        expanded: run.some(n => previous?.get(n.event.event_id)?.expanded),
      };
      for (const n of run) clusters.set(n.event.event_id, cluster);
    }
    run.length = 0;
  }
  for (const node of tree.nodes.values()) {
    const e = node.event;
    const plain = e.type === 'progress' && !e.parent_id && !node.parent && !node.children.length &&
      !e.subagent && !node.outcome && !e.detail && !e.files && !('evidence' in e);
    // Numbered chores and poll counters vary even when the report repeats.
    // Compare only the template, keeping every original title for display.
    const title = plain ? e.text.trim().toLowerCase().replace(/\s+/g, ' ').replace(/\d+/g, '0') : '';
    if (run.length && (!plain || run[0].segment !== node.segment ||
        run[0].event.actor !== e.actor || previousTitle !== title)) flush();
    if (plain) run.push(node);
    previousTitle = title;
  }
  flush();
  return clusters;
}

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
