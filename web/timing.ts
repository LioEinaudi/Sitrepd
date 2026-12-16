import { isBranch, type TreeNode } from './tree.js';
import { t } from './i18n.js';

const two = (n: number) => String(n).padStart(2, '0');

export function stamp(iso: string, year: boolean) {
  const d = new Date(iso);
  const prefix = year ? d.getFullYear() + '/' : '';
  return prefix + two(d.getMonth() + 1) + '/' + two(d.getDate()) + ' ' + two(d.getHours()) + ':' + two(d.getMinutes());
}

export function preciseStamp(iso: string) {
  return stamp(iso, true).replaceAll('/', '-') + ':' + two(new Date(iso).getSeconds());
}

// Only server receipts bound an interval. If the clock moved backwards,
// omit the duration rather than attributing a made-up delay to the agent.
function interval(from: string, to: string, precise: boolean) {
  const ms = Date.parse(to) - Date.parse(from);
  if (!Number.isFinite(ms) || ms < 0) return;
  if (ms > 0 && ms < 1000) return precise ? ms + 'ms' : '<1s';
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return seconds + 's';
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const prefix = hours ? hours + 'h ' : '';
  const suffix = precise ? ' ' + (seconds % 60) + 's' : '';
  return prefix + (minutes % 60) + 'm' + suffix;
}

export function branchDuration(node: TreeNode, precise = false) {
  if (!isBranch(node) && !(node.event.type === 'problem' && node.closure)) return;
  return interval(node.event.received_at, (node.closure ?? node.latest).received_at, precise);
}

export function elapsedLabel(node: TreeNode, previous?: TreeNode) {
  const duration = branchDuration(node, true);
  if (duration) return (node.event.type === 'problem' ? t('排障历时 ', 'Issue duration ') : t('分支历时 ', 'Branch duration ')) + duration;
  if (!previous) return;
  const delta = interval(previous.event.received_at, node.event.received_at, true);
  if (delta) return t('距上一步 +', 'Since previous +') + delta;
}
