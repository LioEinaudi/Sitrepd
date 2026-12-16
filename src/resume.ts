import type { StoredEvent, TaskState } from './protocol.js';

const stage = (event: StoredEvent) => event.subtopic ?? event.session ?? '默认阶段';
const summary = ({ event_id, type, text }: StoredEvent) => ({ event_id, type, text });

// Keep the short report and proof. Long notes are useful for avoiding a failed
// attempt but repeating every node's full detail would drown the handoff.
function entry(event: StoredEvent, index: Map<string, StoredEvent>) {
  const target = 'ref' in event && index.get(event.ref);
  return {
    ...summary(event),
    ...('subagent' in event && event.subagent && { subagent: event.subagent }),
    ...('evidence' in event && event.evidence && { evidence: event.evidence }),
    ...(target && { ref: target.event_id, reference: summary(target) }),
    ...(event.files?.length && { files: event.files }),
  };
}

function deadEnd(event: StoredEvent, index: Map<string, StoredEvent>) {
  const path: StoredEvent[] = [];
  let node = event;
  while ('parent_id' in node && node.parent_id) {
    const parent = index.get(node.parent_id);
    if (!parent || !(parent.seq < node.seq) || parent.type === 'start') break;
    path.push(parent);
    if (parent.type === 'problem') break;
    node = parent;
  }
  // A resolve can close a problem other than its placement parent.
  const item = entry(event, index);
  const reference = item.ref && index.get(item.ref);
  const files = new Set(reference ? reference.files : []);
  for (const step of path.reverse()) step.files?.forEach(file => files.add(file));
  event.files?.forEach(file => files.add(file));
  const context = path.filter(step => step.event_id !== item.ref &&
    (step === path.at(-1) || step.type === 'decision' || step.type === 'problem')).map(summary);
  return { ...item, subtopic: stage(event), context, detail: event.detail, files: [...files] };
}

function followUp(task: TaskState) {
  const { task_id, project } = task;
  // A project name is untrusted report text. Never interpolate shell syntax,
  // terminal controls or Markdown delimiters into a copyable command.
  const title = project && /^[\p{L}\p{M}\p{N} ._:+/-]+$/u.test(project) ? project : '<原项目名>';
  const option = (name: string, value: string) => ` --${name}${value.startsWith('-') ? '=' : ' '}"${value}"`;
  const command = 'sitrepd start "<新目标>"' + (project ? option('project', title) : '') +
    option('parent-task', task_id) + ' --actor "<your-agent>" --next "<第一步>"';
  return { parent_task: task_id, project: project ?? null, command };
}

export function buildBrief(task: TaskState & { events: StoredEvent[] }, url: string, fromBinding = false) {
  const index = new Map(task.events.map(event => [event.event_id, event]));
  const groups = new Map<string, ReturnType<typeof entry>[]>();
  const dropped: ReturnType<typeof deadEnd>[] = [];
  // An unmarked root decision whose only children were abandoned is context
  // for the dead end, not an accepted route. Never invent a dropped outcome.
  const abandoned = new Set<string>();
  const continuing = new Set<string>();
  for (let i = task.events.length - 1; i >= 0; --i) {
    const event = task.events[i];
    if (!('parent_id' in event && event.parent_id)) continue;
    const outcome = 'outcome' in event ? event.outcome : undefined;
    const failed = outcome === 'dropped' || (!outcome && event.type !== 'resolve' &&
      abandoned.has(event.event_id) && !continuing.has(event.event_id));
    (failed ? abandoned : continuing).add(event.parent_id);
  }

  for (const event of task.events) {
    if ('outcome' in event && event.outcome === 'dropped') {
      dropped.push(deadEnd(event, index));
      continue;
    }
    if (event.type === 'start' || event.type === 'problem' || event.type === 'ask') continue;
    if ((event.type === 'decision' || event.type === 'progress') && event.outcome !== 'adopted' &&
        (event.parent_id || event.subagent || (abandoned.has(event.event_id) && !continuing.has(event.event_id)))) continue;
    const name = stage(event);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name)!.push(entry(event, index));
  }

  const { task_id, project, parent_task, status, version, goal, updated_at, open_problems, pending_ask, next } = task;
  const ended = status !== 'running' && status !== 'waiting';
  return {
    task_id, project, parent_task, status, version, base_version: version, goal, subtopic: stage(task.last_event), updated_at, url,
    ended, follow_up_hint: ended && fromBinding ? followUp(task) : null,
    adopted: Array.from(groups, ([subtopic, events]) => ({ subtopic, events })),
    dropped,
    open_problems: open_problems.map(event => ({ ...entry(event, index), detail: event.detail })),
    pending_ask: pending_ask && { ...entry(pending_ask, index), detail: pending_ask.detail },
    next,
  };
}

// Reports are untrusted data. Keep a report on one line and suppress terminal
// control sequences, embedded HTML and Markdown links in pasted handoffs.
function plain(text: string) {
  return text.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ').replace(/[\\`<>\[\]]/g, '\\$&');
}

function line(item: ReturnType<typeof entry> & { detail?: string }) {
  return [
    item.reference && `\`${item.ref}\` ${plain(item.reference.text)} →`,
    `\`${item.event_id}\``,
    item.subagent && `【${plain(item.subagent)}】`,
    plain(item.text),
    item.detail && `· ${plain(item.detail)}`,
    item.evidence && `· 依据 ${plain(item.evidence)}`,
    item.files?.length && `· 文件 ${item.files.map(plain).join('、')}`,
  ].filter(Boolean).join(' ');
}

export function formatBrief(brief: ReturnType<typeof buildBrief>): string {
  const lines = [`# 交接简报 · ${brief.task_id} · ${brief.status}`];
  if (brief.follow_up_hint) {
    lines.push('', '> [!IMPORTANT]', '> **工作区绑定任务已结案。** 有新工作时，请在同一工作区和服务上续单。',
      '> 替换占位符后执行。自定义服务请补上原来的 `--port` 和 `--data-dir`，必要时指定 `--workspace`。',
      '>', '> ```sh', '> ' + brief.follow_up_hint.command, '> ```', '>',
      '> 若本次工作不再需要持续追踪，请先运行 `sitrepd untrack`。', '');
  } else if (!brief.ended) {
    lines.push('', `> **跨 Agent 接力** · 在同一服务续报时指定 \`--task=${brief.task_id}\` 和自己的 \`--actor codex\` 或 \`--actor claude-code\`。`,
      brief.status === 'waiting'
        ? '> 等待原会话的真实答复，再用 `answer --ref` 记录后继续。'
        : '> 阶段性提交用 `progress` 记录验证结果和下一步，保留任务供后续迭代。', '');
  }
  lines.push(
    ...(brief.project ? [`- 项目 · ${plain(brief.project)}`] : []),
    ...(brief.parent_task ? [`- 父任务 · ${plain(brief.parent_task)}`] : []),
    `- version=${brief.version} · ${brief.ended ? '已结束，不再提交' : '下一次提交使用'} base_version=${brief.base_version}`,
    `- 目标 · ${plain(brief.goal)}`,
    `- 当前阶段 · ${plain(brief.subtopic)} · 最后汇报 ${brief.updated_at} · [执行画布](${brief.url})`,
    '', '## 阶段进展与已采纳结论（Adopted）',
  );
  for (const { subtopic, events } of brief.adopted) {
    lines.push(`### ${plain(subtopic)}`);
    for (const event of events) lines.push('- ' + line(event));
  }
  if (!brief.adopted.length) lines.push('暂无');
  lines.push('', '## ⚠️ 已试错排除的死胡同（Dropped Dead-Ends）');
  if (brief.dropped.length) lines.push('切勿重复尝试已被证伪的路线。');
  else lines.push('无');
  for (const item of brief.dropped) {
    const context = item.context.map(step => `\`${step.event_id}\` ${plain(step.text)} → `).join('');
    lines.push(`- ${plain(item.subtopic)} · ${context}${line(item)}`);
  }
  lines.push('', '## 🔴 未解决问题（Open Problems）');
  if (!brief.open_problems.length) lines.push('无');
  for (const item of brief.open_problems) lines.push(`- ${line(item)} · --parent ${item.event_id} / --ref ${item.event_id}`);
  if (brief.pending_ask) lines.push('', '## 待答问题', `- ${line(brief.pending_ask)} · --ref ${brief.pending_ask.event_id}`);
  lines.push('', '## ▶ 当前下一步（Next）', brief.next ? plain(brief.next) : '任务已结束');
  return lines.join('\n');
}
