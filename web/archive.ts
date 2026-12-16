import { elapsedLabel, preciseStamp } from './timing.js';
import { agentTag, kind as typeName, outcomeTag, tone } from './tiles.js';
import { parallel, type EventTree, type TreeNode } from './tree.js';
import { button, el, icon } from './ui.js';

type Jump = (id: string) => void;

function proof(text: string) {
  const result = el('span', 'muted');
  result.setAttribute('role', 'status');
  const copy = button('copy', '复制验证依据', async () => {
    try {
      await navigator.clipboard.writeText(text);
      result.textContent = '已复制';
    } catch {
      result.textContent = '复制失败，请手动选择文字';
    }
  }, icon('copy'), '复制');
  return el('section', 'proof',
    el('div', 'line', el('b', '', '验证依据'), result, copy),
    el('p', 'evidence', text));
}

function evolution(node: TreeNode, jump: Jump) {
  if (!node.children.length) return;
  const name = node.event.type === 'problem' ? '排障方案对比'
    : node.children.length > 1 ? '并行路径对比' : '后续进展';
  const steps = el('section', 'evolution', el('b', '', name + '（共 ' + node.children.length + ' 条）'));
  for (const child of node.children) {
    const { event_id, seq, text } = child.event;
    // Follow only this single path. A nested fork gets its own comparison.
    let end = child;
    while (end.children.length === 1) end = end.children[0];
    const kind = typeName(child);
    const step = button('evolution-step', '#' + seq + ' ' + kind + ' ' + text, () => jump(event_id),
      el('span', 'mono', '#' + seq), agentTag(child.event) ?? el('span', 'step-type', kind),
      el('span', 'excerpt', text), outcomeTag(end, true), icon('right'));
    step.dataset.jump = event_id;
    step.dataset.tone = tone(child);
    step.title = text;
    const row = el('div', 'branch-row', step);
    if (end !== child) {
      const result = end.event;
      const label = '#' + result.seq + ' ' + result.text;
      const target = button('branch-result', label, () => jump(result.event_id),
        icon('next'), el('span', 'excerpt', label));
      target.dataset.jump = result.event_id;
      target.title = label;
      row.append(target);
    }
    steps.append(row);
  }
  return steps;
}

function lineage(node: TreeNode, tree: EventTree, jump: Jump) {
  const { parent, event, closure } = node;
  const links = el('section', 'lineage');
  function link(label: string, target: TreeNode) {
    const { event_id, seq, text } = target.event;
    const excerpt = '#' + seq + ' ' + text;
    const item = button('context-link', label + ' ' + excerpt, () => jump(event_id),
      el('b', '', label), el('span', 'excerpt', excerpt), icon('right'));
    item.dataset.jump = event_id;
    item.dataset.tone = tone(target);
    item.title = excerpt;
    links.append(item);
  }

  // The placement parent and the question or problem being closed can differ.
  const reference = 'ref' in event ? tree.nodes.get(event.ref) : undefined;
  let problem = parent;
  while (problem && problem.event.type !== 'problem') problem = problem.parent;
  if (problem && problem !== parent) link('所属问题', problem);
  if (parent) {
    const title = parent.event.type === 'problem' ? '所属问题'
      : parent.event.type === 'ask' ? '原提问' : '上级节点';
    link(node.related ? '相邻问题' : title, parent);
  }
  if (reference && reference !== parent && reference !== problem) {
    link(event.type === 'resolve' ? '修复的问题' : '答复的提问', reference);
  }
  if (closure) {
    const target = tree.nodes.get(closure.event_id);
    if (target && target.parent !== node && target.parent?.parent !== node) link(closure.type === 'resolve' ? '查看修复' : '查看答复', target);
  }
  const above = parallel(node, -1);
  const below = parallel(node, 1);
  if (above || below) {
    const siblings = el('div', 'line siblings');
    function step(label: string, target?: TreeNode) {
      if (!target) return;
      const { event_id, seq, text } = target.event;
      const item = button('branch-step', label + ' #' + seq, () => jump(event_id), label, '#' + seq);
      item.dataset.jump = event_id;
      item.title = text;
      siblings.append(item);
    }
    step('↑ 上一路径', above);
    step('↓ 下一路径', below);
    links.append(siblings);
  }
  return links.hasChildNodes() ? links : undefined;
}

export function archive(node: TreeNode, tree: EventTree, jump: Jump, close: () => void) {
  const { event, closure } = node;
  const ordered = Array.from(tree.nodes.values());
  const index = ordered.indexOf(node);
  const previous = ordered[index - 1];
  const next = ordered[index + 1];
  const elapsed = elapsedLabel(node, previous);
  const fix = closure?.type === 'resolve' ? closure : undefined;
  const evidence = 'evidence' in event ? event.evidence : fix?.evidence;
  const back = button('', '上一节点', () => jump(previous.event.event_id), icon('back'), '上一节点');
  const forward = button('', '下一节点', () => jump(next.event.event_id), '下一节点', icon('next'));
  back.disabled = !previous;
  forward.disabled = !next;
  const received = el('time', '', preciseStamp(event.received_at));
  received.dateTime = event.received_at;
  const signature = el('footer', 'signature', received, ' · ' + node.segment.name, ' · ' + event.actor,
    'subagent' in event && event.subagent && ' · ' + event.subagent, ' · Agent 自报');
  signature.title = signature.textContent!;

  return el('article', 'archive',
    el('div', 'line archive-head', el('span', 'tag', typeName(node)), el('strong', 'mono', '#' + event.seq),
      elapsed && el('span', 'elapsed', elapsed), button('dismiss', '关闭详情', close, icon('close'))),
    (node.outcome || 'subagent' in event) && el('div', 'line attribution', agentTag(event), outcomeTag(node)),
    el('p', 'original', event.text),
    event.detail && el('section', 'technical', el('b', '', '技术说明'), el('p', 'detail', event.detail)),
    event.files?.length ? el('section', 'files', el('b', 'line', icon('file'), '涉及文件'),
      el('div', 'file-list', ...event.files.map(path => el('code', 'mono file-chip', path)))) : undefined,
    fix && el('section', 'resolution', el('b', '', '最终修复方案'), el('p', '', fix.text)),
    evidence && proof(evidence),
    'next' in event && el('p', 'next-step', el('b', '', closure ? '当时的下一步' : '下一步'), event.next),
    lineage(node, tree, jump), evolution(node, jump),
    el('div', 'line roam', back, forward), signature);
}
