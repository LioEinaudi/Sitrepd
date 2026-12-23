import type { StoredEvent } from './types.js';
import { explanation, reviewLabel, type DecisionReview } from './decision-reviews.js';
import { elapsedLabel, preciseStamp } from './timing.js';
import { agentTag, isMethodResult, kind as typeName, outcomeTag, tone, topicLabel } from './tiles.js';
import { t } from './i18n.js';
import { parallel, type EventTree, type TreeNode } from './tree.js';
import { button, el, icon } from './ui.js';

type Jump = (id: string) => void;

function proof(text: string) {
  const result = el('span', 'muted');
  result.setAttribute('role', 'status');
  const copy = button('copy', t('复制验证依据', 'Copy evidence'), async () => {
    try {
      await navigator.clipboard.writeText(text);
      result.textContent = t('已复制', 'Copied');
    } catch {
      result.textContent = t('复制失败，请手动选择文字', 'Copy failed. Select the text manually.');
    }
  }, icon('copy'), t('复制', 'Copy'));
  return el('section', 'proof',
    el('div', 'line', el('b', '', t('验证依据', 'Evidence')), result, copy),
    el('p', 'evidence', text));
}

function evolution(node: TreeNode, jump: Jump) {
  if (!node.children.length) return;
  const name = node.event.type === 'problem' ? t('排障方案对比', 'Compare approaches')
    : node.children.length > 1 ? t('并行路径对比', 'Parallel paths') : t('后续进展', 'Follow-up');
  const count = node.children.length;
  const steps = el('section', 'evolution', el('b', '', name + t(`（共 ${count} 条）`, ` (${count})`)));
  for (const child of node.children) {
    const { event_id, seq, text } = child.event;
    const method = child.event.type === 'method';
    // Keep a method's measured result reachable even when a fix follows it.
    let end = child;
    while (end.children.length === 1) {
      end = end.children[0];
      if (method && (end.event.type === 'progress' || end.event.type === 'resolve')) break;
    }
    const kind = typeName(child);
    const agent = agentTag(child.event);
    const methodStep = method || isMethodResult(child);
    const step = button('evolution-step', '#' + seq + ' ' + kind + ' ' + text, () => jump(event_id),
      el('span', 'mono', '#' + seq), (methodStep || !agent) && el('span', 'step-type', kind), agent,
      el('span', 'excerpt', text), outcomeTag(methodStep ? child : end, true), icon('right'));
    step.dataset.jump = event_id;
    step.dataset.tone = tone(child);
    step.title = text;
    const row = el('div', 'branch-row', step);
    if (end !== child) {
      const result = end.event;
      const label = '#' + result.seq + ' ' + (methodStep ? typeName(end) + ' · ' : '') + result.text;
      const badge = methodStep && outcomeTag(end, true);
      const target = button('branch-result', badge ? label + ' · ' + badge.textContent : label,
        () => jump(result.event_id), icon('next'), el('span', 'excerpt', label), badge);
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
  const issue = t('所属问题', 'Related issue');
  if (problem && problem !== parent) link(issue, problem);
  if (parent) {
    const title = parent.event.type === 'problem' ? issue
      : parent.event.type === 'ask' ? t('原提问', 'Question')
      : parent.event.type === 'method' || isMethodResult(parent) ? typeName(parent) : t('上级节点', 'Parent');
    link(node.related ? t('相邻问题', 'Adjacent issue') : title, parent);
  }
  if (reference && reference !== parent && reference !== problem) {
    link(event.type === 'resolve' ? t('修复的问题', 'Resolved issue') : t('答复的提问', 'Answered question'), reference);
  }
  if (closure) {
    const target = tree.nodes.get(closure.event_id);
    if (target && target.parent !== node && target.parent?.parent !== node) {
      link(closure.type === 'resolve' ? t('查看修复', 'View fix') : t('查看答复', 'View answer'), target);
    }
  }
  const above = parallel(node, -1);
  const below = parallel(node, 1);
  if (above || below) {
    const siblings = el('div', 'line siblings');
    function step(label: string, target?: TreeNode) {
      if (!target) return;
      const { event_id, seq, text } = target.event;
      const item = button('branch-step', label + ' #' + seq, () => jump(event_id), label, ' #' + seq);
      item.dataset.jump = event_id;
      item.title = text;
      siblings.append(item);
    }
    step(t('↑ 上一路径', '↑ Previous lane'), above);
    step(t('↓ 下一路径', '↓ Next lane'), below);
    links.append(siblings);
  }
  return links.hasChildNodes() ? links : undefined;
}

export function reviewCard(review: DecisionReview) {
  return el('section', 'decision-review',
    el('h2', 'line', icon('issue'), reviewLabel()),
    el('p', '', explanation(review)),
    el('p', 'muted', t('请根据当前情况复核历史自报。原决策及采纳状态保持不变。',
      'Check whether the decision still applies. The original report and its outcome are unchanged.')));
}

export function archive(node: TreeNode, tree: EventTree, jump: Jump, close: () => void,
    events: StoredEvent[], replay?: (cursor: number) => void, showKind?: () => void, reminders?: HTMLElement,
    review?: DecisionReview) {
  const { event, closure } = node;
  const at = (index: number) => tree.nodes.get(events[index]?.event_id);
  const previous = at(event.seq - 2);
  const next = at(event.seq);
  const elapsed = elapsedLabel(node, previous);
  const fix = closure?.type === 'resolve' ? closure : undefined;
  const evidence = 'evidence' in event ? event.evidence : fix?.evidence;
  const prevLabel = t('上一节点', 'Previous node');
  const nextLabel = t('下一节点', 'Next node');
  const back = button('', prevLabel, () => jump(previous!.event.event_id), icon('back'), prevLabel);
  const forward = button('', nextLabel, () => jump(next!.event.event_id), nextLabel, icon('next'));
  back.disabled = !previous;
  forward.disabled = !next;
  const received = el('time', '', preciseStamp(event.received_at));
  received.dateTime = event.received_at;
  const topic = event.subtopic ?? event.session ?? topicLabel(node.segment);
  const signature = el('footer', 'signature', received, ' · ' + topic, ' · ' + event.actor,
    'subagent' in event && event.subagent && ' · ' + event.subagent, t(' · Agent 自报', ' · Agent report'));
  signature.title = signature.textContent!;

  const label = t('从此节点回放', 'Replay from here');
  const start = replay && button('', label, () => replay(event.seq), icon('start'), label);
  if (start) start.id = 'replay-node';
  return el('article', 'archive',
    el('div', 'line archive-head', el('span', 'tag', typeName(node)), el('strong', 'mono', '#' + event.seq),
      elapsed && el('span', 'elapsed', elapsed), button('dismiss', t('关闭详情', 'Close details'), close, icon('close'))),
    showKind && el('div', 'line', t('此类别已隐藏', 'Category hidden'),
      button('primary show-category', t('显示该类节点', 'Show category'), showKind, t('显示该类节点', 'Show category'))),
    (node.outcome || 'subagent' in event) && el('div', 'line attribution', agentTag(event), outcomeTag(node)),
    el('section', 'summary', el('h2', '', t('总结', 'Summary')), el('p', 'original', event.text)),
    event.detail && el('section', 'description', el('h2', '', t('详细描述', 'Description')), el('p', 'detail', event.detail)),
    review && reviewCard(review),
    event.files?.length ? el('section', 'files', el('b', 'line', icon('file'), t('涉及文件', 'Files')),
      el('div', 'file-list', ...event.files.map(path => el('code', 'mono file-chip', path)))) : undefined,
    fix && el('section', 'resolution', el('b', '', t('最终修复方案', 'Resolution')), el('p', '', fix.text)),
    evidence && proof(evidence),
    'next' in event && el('p', 'next-step', el('b', '', closure ? t('当时的下一步', 'Next at the time') : t('下一步', 'Next')), event.next),
    reminders, lineage(node, tree, jump), evolution(node, jump),
    el('div', 'line roam', back, forward), start, signature,
    el('p', 'muted', t('actor 和 subagent 均为自报标签。report.token 授予写入权限，无法验证作者身份。',
      'Agents declare actor and subagent labels. report.token authorizes writes without verifying author identity.')));
}
