import { relative, resolve } from 'node:path';
import type { Endpoint, Task } from './client.js';
import { defaultConfig } from './config.js';
import { idSchema, type StoredEvent, type TaskState } from './protocol.js';

const stage = (event: StoredEvent) => event.subtopic ?? event.session ?? '默认阶段';
const summary = ({ seq, event_id, type, actor, text }: StoredEvent) => ({ seq, event_id, type, actor, text });
const recentLimit = 5;

export function currentSubtopic(task: Task) {
  if (task.subtopic !== undefined) return task.subtopic;
  // Older services omit the main stage. Incremental reads may have only
  // last_event, which is useful here only when it belongs to the main agent.
  const main = (event: StoredEvent) => !('subagent' in event && event.subagent) && (event.subtopic || event.session);
  const latest = main(task.last_event) ? task.last_event : task.events.findLast(main);
  return latest?.subtopic ?? latest?.session;
}

function entry(event: StoredEvent, index: Map<string, StoredEvent>) {
  const target = 'ref' in event && index.get(event.ref);
  return {
    ...summary(event),
    detail: event.detail,
    files: event.files,
    ...('subagent' in event && event.subagent && { subagent: event.subagent }),
    ...('evidence' in event && event.evidence && { evidence: event.evidence }),
    ...(target && { ref: target.event_id, reference: summary(target) }),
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
  return { ...item, subtopic: stage(event), context, files: [...files] };
}

type Location = Endpoint & { workspace?: string };

function option(name: string, value: string) {
  return ` --${name}${value.startsWith('-') ? '=' : ' '}"${value}"`;
}

function pathOption(name: string, path: string, placeholder: string) {
  // Allow drive letters and spaces, but no shell substitutions, controls or
  // trailing backslashes that would escape the closing quote on Windows.
  const value = process.platform === 'win32' ? resolve(path).replace(/\\$/, '/') : resolve(path);
  const safe = /^[\p{L}\p{M}\p{N} ._:+/\\-]+$/u.test(value) && !value.endsWith('\\');
  return option(name, safe ? value : placeholder);
}

function locationOptions(context?: Location) {
  if (!context) return '';
  // Another session may not share this process's environment overrides.
  const defaults = defaultConfig();
  const { port, dataDir, workspace } = context;
  return (port !== defaults.port ? ` --port ${port}` : '') +
    (relative(defaults.dataDir, dataDir) ? pathOption('data-dir', dataDir, '<原数据目录>') : '') +
    (workspace && relative(process.cwd(), workspace) ? pathOption('workspace', workspace, '<原工作区>') : '');
}

export function serviceHint(endpoint: Endpoint) {
  const options = locationOptions({ port: endpoint.port, dataDir: endpoint.dataDir });
  return options && `固定任务时请同时传入${options}，或设置 SITREPD_PORT / SITREPD_DATA_DIR。`;
}

function followUp(task: TaskState, options: string) {
  const { task_id, project } = task;
  // A project name is untrusted report text. Never interpolate shell syntax,
  // terminal controls or Markdown delimiters into a copyable command.
  const title = project && /^[\p{L}\p{M}\p{N} ._:+/-]+$/u.test(project) ? project : '<原项目名>';
  const command = 'sitrepd start "<新目标>"' + (project ? option('project', title) : '') +
    option('parent-task', task_id) + ' --actor "<your-agent>" --next "<第一步>"' + options;
  return { parent_task: task_id, project: project ?? null, command, untrack_command: 'sitrepd untrack' + options };
}

function handoff(task: TaskState, options: string) {
  const ref = idSchema.safeParse(task.pending_ask?.event_id);
  const report = task.status === 'waiting'
    ? 'answer "<真实答复>"' + option('ref', ref.success ? ref.data : '<提问 ID>')
    : 'progress "<阶段进展>"';
  return `sitrepd ${report} --task=${task.task_id} --actor "<your-agent>" --next "<下一步>"${options}`;
}

export function buildBrief(task: Task, url: string, fromBinding = false, context?: Location) {
  const index = new Map(task.events.map(event => [event.event_id, event]));
  const groups = new Map<string, ReturnType<typeof entry>[]>();
  const milestones: ReturnType<typeof entry>[] = [];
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
    const item = entry(event, index);
    groups.get(name)!.push(item);
    // Count accepted milestones across stages. An answer or a late branch
    // update should not evict an earlier validation result.
    if (event.type !== 'answer') milestones.push(item);
    if (milestones.length > recentLimit) {
      const older = milestones.shift()!;
      const chars = Array.from(older.detail ?? '');
      if (chars.length > 240) older.detail = chars.slice(0, 240).join('') + '…';
    }
  }

  const { task_id, project, parent_task, status, version, goal, actor, updated_at, open_problems, pending_ask, next } = task;
  const subtopic = currentSubtopic(task) ?? '默认阶段';
  const active_subagents = Object.entries(task.subagent_states ?? {})
    // Older snapshots did not record the implicit adoption of a resolve.
    .filter(([, state]) => !state.outcome && index.get(state.event_id)?.type !== 'resolve')
    .map(([subagent, state]) => ({ subagent, ...state }));
  const recent = task.events.slice(-recentLimit).filter(event => event.type !== 'start').map(event => ({
    ...entry(event, index), subtopic: stage(event), ...('outcome' in event && { outcome: event.outcome }),
  }));
  const ended = status !== 'running' && status !== 'waiting';
  const options = locationOptions(context);
  return {
    task_id, project, parent_task, status, version, base_version: version, goal, actor, subtopic, updated_at, url,
    ended, follow_up_hint: ended && fromBinding ? followUp(task, options) : null,
    service_hint: context && serviceHint(context) || undefined,
    handoff_command: ended ? null : handoff(task, options),
    adopted: Array.from(groups, ([subtopic, events]) => ({ subtopic, events })),
    dropped, recent, active_subagents,
    open_problems: open_problems.map(event => entry(event, index)),
    pending_ask: pending_ask && entry(pending_ask, index),
    next,
  };
}

// Reports are untrusted data. Keep a report on one line and suppress terminal
// control sequences, embedded HTML and Markdown links in pasted handoffs.
function plain(text: string) {
  return text.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ').replace(/[\\`<>\[\]]/g, '\\$&');
}

function byline({ seq, event_id, actor }: Pick<StoredEvent, 'seq' | 'event_id' | 'actor'>) {
  return `#${seq} \`${event_id}\` by ${plain(actor)}`;
}

function line(item: ReturnType<typeof entry>) {
  return [
    item.reference && `${byline(item.reference)} ${plain(item.reference.text)} →`,
    byline(item),
    item.subagent && `【${plain(item.subagent)}】`,
    plain(item.text),
    item.detail && `· ${plain(item.detail)}`,
    item.evidence && `· 依据 ${plain(item.evidence)}`,
    item.files?.length && `· 文件 ${item.files.map(plain).join('、')}`,
  ].filter(Boolean).join(' ');
}

export function formatBrief(brief: ReturnType<typeof buildBrief>): string {
  const lines = [`# 交接简报 · ${brief.task_id} · ${brief.status}`];
  if (brief.service_hint) lines.push('', '> ' + brief.service_hint);
  if (brief.follow_up_hint) {
    lines.push('', '> [!IMPORTANT]', '> **工作区绑定任务已结案。** 有新工作时，请在同一工作区和服务上续单。',
      '> 替换占位符后执行。start 会生成新 ID，续报时使用新任务的 `--task` 或更新 `SITREPD_TASK`。',
      '>', '> ```sh', '> ' + brief.follow_up_hint.command, '> ```', '>',
      `> 若不再需要持续追踪，请运行 \`${brief.follow_up_hint.untrack_command}\`。`, '');
  } else if (brief.handoff_command) {
    lines.push('', `> **跨 Agent 接力** · 每次上报固定 \`--task=${brief.task_id}\` 或设置 \`SITREPD_TASK=${brief.task_id}\`，用 \`--actor\` 标明自己的身份。`,
      brief.status === 'waiting'
        ? '> 等待原会话的真实答复，再用 `answer --ref` 记录后继续。'
        : '> 阶段性提交用 `progress` 记录验证结果和下一步，保留任务供后续迭代。',
      '>', '> ```sh', '> ' + brief.handoff_command, '> ```', '');
  }
  lines.push(
    ...(brief.project ? [`- 项目 · ${plain(brief.project)}`] : []),
    ...(brief.parent_task ? [`- 父任务 · ${plain(brief.parent_task)}`] : []),
    `- version=${brief.version} · ${brief.ended ? '已结束，不再提交' : '下一次提交使用'} base_version=${brief.base_version}`,
    `- 目标 · ${plain(brief.goal)}`,
    `- 当前阶段 · ${plain(brief.subtopic)} · 主干汇报者 ${plain(brief.actor)} · 最后汇报 ${brief.updated_at} · [执行画布](${brief.url})`,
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
    const context = item.context.map(step => `${byline(step)} ${plain(step.text)} → `).join('');
    lines.push(`- ${plain(item.subtopic)} · ${context}${line(item)}`);
  }
  lines.push('', '## 🔴 未解决问题（Open Problems）');
  if (!brief.open_problems.length) lines.push('无');
  for (const item of brief.open_problems) lines.push(`- ${line(item)} · --parent ${item.event_id} / --ref ${item.event_id}`);
  if (brief.pending_ask) lines.push('', '## 待答问题', `- ${line(brief.pending_ask)} · --ref ${brief.pending_ask.event_id}`);
  if (brief.active_subagents.length) {
    lines.push('', '## 🤖 进行中的子代理分支（Active Sub-Agents）');
    for (const branch of brief.active_subagents) {
      lines.push(`- ${byline(branch)} 【${plain(branch.subagent)}】 ${plain(branch.text)} · 下一步 ${plain(branch.next)}`);
    }
  }
  lines.push('', '## ▶ 当前下一步（Next）', brief.next ? plain(brief.next) : '任务已结束');
  return lines.join('\n');
}
