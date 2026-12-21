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

function mapEvents(events: StoredEvent[], seen: number, legacyThrough: number) {
  const segments: Segment[] = [];
  const nodes = new Map<string, TreeNode>();
  const closed = new Set<string>();
  for (const e of events) if (e.type === 'resolve' && e.seq <= legacyThrough) closed.add(e.ref);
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
  return { segments, nodes };
}

function aggregate(ordered: TreeNode[], length: number) {
  // A parent always precedes its descendants. Fold once in reverse sequence
  // order, including deep branches, without recursion or timestamp sorting.
  for (let i = length - 1; i >= 0; i--) {
    const node = ordered[i];
    const parent = node.parent;
    if (!parent) continue;
    parent.unread += node.unread;
    parent.size += node.size;
    if (node.latest.seq > parent.latest.seq) parent.latest = node.latest;
  }
}

function dropCandidates(ordered: TreeNode[], mark: (node: TreeNode, resolution: number) => void) {
  // An unmarked alternative ends when the same problem is resolved. Never
  // infer an outcome for an open problem, an unrelated task or a later report.
  const resolvedBy = new Map<TreeNode, number>();
  for (const node of ordered) {
    const end = node.event.type === 'problem' ? node.closure?.seq : node.parent && resolvedBy.get(node.parent);
    if (!end) continue;
    resolvedBy.set(node, end);
    if (!node.outcome && !node.related && node.event.seq < end &&
        (node.event.type === 'progress' || node.event.type === 'decision' || node.event.type === 'method')) mark(node, end);
  }
}

export function buildTree(events: StoredEvent[], seen = 0) {
  const tree = mapEvents(events, seen, Infinity);
  const ordered = Array.from(tree.nodes.values());
  aggregate(ordered, ordered.length);
  dropCandidates(ordered, node => { if (!node.children.length) node.outcome = 'dropped'; });
  return tree;
}

export type EventTree = ReturnType<typeof buildTree>;

// Keep the horizon's placement parents, but expose only prefix references.
// A legacy decision changes parent when its problem closes, so layout owns
// the lifetime of this workspace and replaces it across those boundaries.
export function replayTree(events: StoredEvent[], seen: number, legacyThrough: number) {
  // All replay arrays use the complete, contiguous receipt stream from #1.
  if (events.some((event, i) => event.seq !== i + 1)) throw new RangeError('Non-contiguous replay history');
  const tree = mapEvents(events, seen, legacyThrough);
  const ordered = Array.from(tree.nodes.values());
  const closures = ordered.map(node => node.closure);
  const dropAt = new Uint32Array(ordered.length);
  dropCandidates(ordered, (node, resolution) => { dropAt[node.event.seq - 1] = resolution; });
  let count = ordered.length;

  function reveal(cursor: number) {
    // Events, segment members, roots and sibling lists are all in receipt
    // order. Shrinking a prefix always removes the last item of each list.
    while (count > cursor) {
      const { event, segment, parent } = ordered[--count];
      tree.nodes.delete(event.event_id);
      (parent?.children ?? segment.roots).pop();
      segment.nodes.pop();
      const last = segment.nodes.at(-1);
      if (last) segment.end = last.event.received_at;
      else tree.segments.pop();
    }
    while (count < cursor) {
      const node = ordered[count++];
      const { event, segment, parent } = node;
      tree.nodes.set(event.event_id, node);
      (parent?.children ?? segment.roots).push(node);
      if (!segment.nodes.length) tree.segments.push(segment);
      segment.nodes.push(node);
      segment.end = event.received_at;
    }
    for (let i = 0; i < cursor; i++) {
      const node = ordered[i], closure = closures[i];
      node.closure = closure && closure.seq <= cursor ? closure : undefined;
      if (dropAt[i]) node.outcome = dropAt[i] <= cursor && !node.children.length ? 'dropped' : undefined;
      node.latest = node.event;
      node.size = 1;
      node.unread = Number(node.event.seq > seen);
    }
    aggregate(ordered, cursor);
  }
  return { tree, reveal };
}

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
