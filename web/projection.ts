import type { EventTree, TreeNode } from './tree.js';

export const NODE_KINDS = [
  'start', 'progress', 'attempt', 'result', 'method', 'problem',
  'resolve', 'decision', 'ask', 'answer', 'finish',
] as const;
export type NodeKind = typeof NODE_KINDS[number];

// Always classify against the canonical parent. An inferred dropped outcome
// changes the badge, but does not turn the original attempt into a result.
export function nodeKind({ event, parent }: TreeNode): NodeKind {
  if (event.type !== 'progress') return event.type;
  if (!parent) return 'progress';
  return parent.event.type === 'method' || 'outcome' in event ? 'result' : 'attempt';
}

export interface ProjectionOptions {
  compactMode?: 'compact' | 'full';
  expandedCapsuleIds?: ReadonlySet<string>;
  // Prior expanded members let both halves of a split inherit expansion.
  expandedMemberIds?: ReadonlySet<string>;
  focusedId?: string;
  visibleNodeKinds?: ReadonlySet<NodeKind>;
  foldedBranchIds?: ReadonlySet<string>;
  spotlight?: boolean;
  seen?: number;
  replayHorizon?: number;
}

export interface Capsule {
  id: string;
  members: TreeNode[];
  firstSeq: number;
  lastSeq: number;
  count: number;
  unread: number;
  latestTitle: string;
  hasDecision: boolean;
  expanded: boolean;
}

export type ProjectedItem = {
  id: string;
  source: TreeNode;
  root: TreeNode;
  parent?: ProjectedItem;
  children: ProjectedItem[];
  ancestor?: TreeNode;
  dimmed: boolean;
} & (
  | { type: 'event'; kind: NodeKind }
  | { type: 'capsule' } & Capsule
  | { type: 'junction' }
);

export interface ProjectedTree {
  items: ProjectedItem[];
  roots: ProjectedItem[];
  byId: Map<string, ProjectedItem>;
  byReceipt: Map<string, ProjectedItem>;
  bySeq: (ProjectedItem | undefined)[];
  states: Map<string, 'visible' | 'masked' | 'capsule' | 'branch-folded'>;
  capsules: Map<string, Capsule>;
  membership: Map<string, Capsule>;
  latest?: ProjectedItem;
}

interface Slot {
  node: TreeNode;
  root: TreeNode;
  kind: NodeKind;
  visible: boolean;
  foldedBy?: Slot;
  head?: ProjectedItem;
}

function sameReporter(a: TreeNode, b: TreeNode) {
  const x = a.event, y = b.event;
  return x.actor === y.actor &&
    ('subagent' in x ? x.subagent : undefined) === ('subagent' in y ? y.subagent : undefined);
}

// A late branch receipt from a past segment is not a handoff on the spine.
function handoff(a: TreeNode, b: TreeNode) {
  return (a.segment === b.segment || (!a.parent && !b.parent)) && !sameReporter(a, b);
}

function runClass({ node, kind, visible, foldedBy }: Slot, options: ProjectionOptions) {
  const { event, children, parent } = node;
  if (!visible || foldedBy || node.related || node.outcome ||
      (event.type !== 'progress' && event.type !== 'decision')) return;
  if (children.length && (event.type === 'decision' || children.length > 1 ||
      options.foldedBranchIds?.has(event.event_id))) return;
  if (parent) {
    if (kind === 'result' || parent.event.type === 'problem' || parent.children.length > 1) return;
    // Parent or child may arrive far from this receipt in an interleaved history.
    if (!sameReporter(node, parent) || (children.length && !sameReporter(node, children[0]))) return;
    return 'chain';
  }
  if (children.length || event.subagent || event.parent_id) return;
  if (event.type === 'decision' || event.detail?.trim() || event.files?.length) return 'detail';
  if (!event.detail && !event.files && !('evidence' in event)) {
    return 'plain:' + event.text.trim().toLowerCase().replace(/\s+/g, ' ').replace(/\d+/g, '0');
  }
}

export function capsuleId(firstId: string) {
  return '@d:' + firstId;
}

function groupDetails(slots: Slot[], options: ProjectionOptions, view: ProjectedTree) {
  let run: TreeNode[] = [];
  let current: string | undefined;
  function flush() {
    if (run.length >= 3) {
      const first = run[0].event, last = run.at(-1)!.event;
      const id = capsuleId(first.event_id);
      const capsule: Capsule = {
        id, members: run, firstSeq: first.seq, lastSeq: last.seq, count: run.length, latestTitle: last.text,
        unread: 0, hasDecision: false, expanded: !!options.expandedCapsuleIds?.has(id),
      };
      for (const node of run) {
        const key = node.event.event_id;
        view.membership.set(key, capsule);
        capsule.hasDecision ||= node.event.type === 'decision';
        capsule.expanded ||= options.focusedId === key || !!options.expandedMemberIds?.has(key);
        // Canonical unread includes descendants. Every eligible node has at most one child.
        capsule.unread += options.seen === undefined
          ? node.unread - (node.children[0]?.unread ?? 0)
          : Number(node.event.seq > options.seen);
      }
      view.capsules.set(id, capsule);
      run = [];
    } else run.length = 0;
  }
  for (let i = 0; i < slots.length; i++) {
    const { node } = slots[i];
    const prev = slots[i - 1]?.node, next = slots[i + 1]?.node;
    const boundary = (prev && handoff(prev, node)) || (next && handoff(node, next));
    const key = boundary ? undefined : runClass(slots[i], options);
    if (run.length && (key !== current || prev.segment !== node.segment ||
        prev.event.seq + 1 !== node.event.seq || (key === 'chain' && node.parent !== prev))) flush();
    if (key) run.push(node);
    current = key;
  }
  flush();
}

// The input is a complete semantic tree (or an already revealed replay
// prefix). No mask or detail group may affect closures or inferred outcomes.
export function projectTree(tree: EventTree, options: ProjectionOptions = {}): ProjectedTree {
  const view: ProjectedTree = {
    items: [], roots: [], byId: new Map(), byReceipt: new Map(), bySeq: [], states: new Map(),
    capsules: new Map(), membership: new Map(),
  };
  const slots = new Map<TreeNode, Slot>();
  for (const node of tree.nodes.values()) {
    if (options.replayHorizon !== undefined && node.event.seq > options.replayHorizon) {
      throw new RangeError('Reveal the replay prefix before projection');
    }
    const parent = node.parent && slots.get(node.parent);
    const kind = nodeKind(node);
    slots.set(node, {
      node, kind, root: parent?.root ?? node, visible: options.visibleNodeKinds?.has(kind) ?? true,
      foldedBy: parent?.foldedBy ??
        (parent?.visible && options.foldedBranchIds?.has(parent.node.event.event_id) ? parent : undefined),
    });
  }
  const ordered = Array.from(slots.values());
  if (options.compactMode !== 'full') groupDetails(ordered, options, view);

  // Cache each subtree's exposed head. Reading heads in original sibling
  // order keeps a late surviving descendant in its original lane.
  for (let i = ordered.length - 1; i >= 0; i--) {
    const slot = ordered[i];
    if (slot.foldedBy) continue;
    const { node: source, root, kind } = slot;
    const children: ProjectedItem[] = [];
    for (const child of source.children) {
      const head = slots.get(child)!.head;
      if (head) children.push(head);
    }
    const id = source.event.event_id;
    const capsule = view.membership.get(id);
    if ((!slot.visible && children.length < 2) ||
        (capsule && !capsule.expanded && capsule.members[0] !== source)) {
      slot.head = children[0];
      continue;
    }
    if (!slot.visible) {
      slot.head = { type: 'junction', id: '@j:' + id, source, root, children, dimmed: false };
    } else if (capsule && !capsule.expanded) {
      slot.head = { type: 'capsule', ...capsule, source, root, children, dimmed: !!options.spotlight && !capsule.hasDecision };
    } else {
      const dimmed = !!options.spotlight && !source.outcome && kind !== 'problem' && kind !== 'method' &&
        kind !== 'result' && kind !== 'decision' && kind !== 'resolve';
      slot.head = { type: 'event', id, source, root, kind, children, dimmed };
    }
    for (const child of children) child.parent = slot.head;
  }

  // Emit in receipt order, independently of the original spine slot order.
  for (const { node, visible, foldedBy, head } of ordered) {
    const { event_id: id, seq } = node.event;
    if (!node.parent && head) view.roots.push(head);
    if (head?.source === node) {
      head.ancestor = head.parent?.type === 'event' ? head.parent.source : head.parent?.ancestor;
      view.items.push(head);
      view.byId.set(head.id, head);
    }
    if (!visible) {
      view.states.set(id, 'masked');
      view.bySeq[seq] = undefined;
      continue;
    }
    const capsule = view.membership.get(id);
    const item = foldedBy?.head ?? (capsule && !capsule.expanded ? view.byId.get(capsule.id)! : head!);
    view.states.set(id, foldedBy ? 'branch-folded' : item.type === 'capsule' ? 'capsule' : 'visible');
    view.byReceipt.set(id, item);
    view.bySeq[seq] = item;
    view.latest = item;
  }
  return view;
}
