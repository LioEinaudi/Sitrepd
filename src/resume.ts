import { relative, resolve } from 'node:path';
import type { Endpoint, Task } from './client.js';
import { defaultConfig } from './config.js';
import { idSchema, type StoredEvent, type TaskState } from './protocol.js';

const stage = (event: StoredEvent) => event.subtopic ?? event.session ?? '默认阶段';
const summary = ({ seq, event_id, type, actor, text }: StoredEvent) => ({ seq, event_id, type, actor, text });
const recentLimit = 5;
const deadEndLimit = 8;
const notice = '事件较多，跨 Agent 接力推荐使用 `sitrepd resume --compact` 降低上下文占用。';

function shorten(text: string, limit: number) {
  if (text.length <= limit) return text;
  const chars = Array.from(text);
  return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : text;
}

export function currentSubtopic(task: Task) {
  if (task.subtopic !== undefined) return task.subtopic;
  // Older services omit the main stage. Incremental reads may have only
  // last_event, which is useful here only when it belongs to the main agent.
  const main = (event: StoredEvent) => !('subagent' in event && event.subagent) && (event.subtopic || event.session);
  const latest = main(task.last_event) ? task.last_event : task.events.findLast(main);
  return latest?.subtopic ?? latest?.session;
}

function entry(event: StoredEvent, index: Map<string, StoredEvent>, detailLimit?: number) {
  const target = 'ref' in event && index.get(event.ref);
  return {
    ...summary(event),
    detail: event.detail && detailLimit ? shorten(event.detail, detailLimit) : event.detail,
    files: event.files,
    ...('subagent' in event && event.subagent && { subagent: event.subagent }),
    ...('evidence' in event && event.evidence && { evidence: event.evidence }),
    ...(target && { ref: target.event_id, reference: summary(target) }),
  };
}

function deadEnd(event: StoredEvent, index: Map<string, StoredEvent>, compact = false) {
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
  const item = entry(event, index, compact ? 160 : undefined);
  const reference = item.ref && index.get(item.ref);
  const files = new Set(reference ? reference.files : []);
  for (const step of path.reverse()) step.files?.forEach(file => files.add(file));
  event.files?.forEach(file => files.add(file));
  const context = path.filter(step => step.event_id !== item.ref &&
    (step === path.at(-1) || step.type === 'decision' || step.type === 'problem'));
  if (!compact) return { ...item, subtopic: stage(event), context: context.map(summary), files: [...files] };
  // A long chain of abandoned decisions must not reintroduce the entire history.
  const steps = context.slice(-2).map(step => ({ ...summary(step), text: shorten(step.text, 120) }));
  // Prefer the final event's files when the merged path exceeds one report.
  const keyFiles = files.size <= 20 ? [...files] : [...new Set([...(event.files ?? []), ...files])].slice(0, 20);
  return { ...item, subtopic: stage(event), context: steps, files: keyFiles };
}

type Location = Endpoint & { workspace?: string };

function option(name: string, value: string) {
  return ` --${name}${value.startsWith('-') ? '=' : ' '}"${value}"`;
}

function encodedOption(name: string, value: string) {
  return ` --${name}-b64=${Buffer.from(value).toString('base64url')}`;
}

function pathOption(name: string, path: string, placeholder: string, compact: boolean) {
  // Allow drive letters and spaces, but no shell substitutions, controls or
  // trailing backslashes that would escape the closing quote on Windows.
  const value = process.platform === 'win32' ? resolve(path).replace(/\\$/, '/') : resolve(path);
  const safe = /^[\p{L}\p{M}\p{N} ._:+/\\-]+$/u.test(value) && !value.endsWith('\\') && !value.includes('\\\\');
  if (!safe && compact) return encodedOption(name, resolve(path));
  return option(name, safe ? value : placeholder);
}

function locationOptions(context?: Location, compact = false) {
  if (!context) return '';
  // Another session may not share this process's environment overrides.
  const defaults = defaultConfig();
  const { port, dataDir, workspace } = context;
  return (compact || port !== defaults.port ? ` --port ${port}` : '') +
    (compact || relative(defaults.dataDir, dataDir) ? pathOption('data-dir', dataDir, '<原数据目录>', compact) : '') +
    (workspace && (compact || relative(process.cwd(), workspace)) ? pathOption('workspace', workspace, '<原工作区>', compact) : '');
}

export function serviceHint(endpoint: Endpoint) {
  const options = locationOptions({ port: endpoint.port, dataDir: endpoint.dataDir });
  return options && `固定任务时请同时传入${options}，或设置 SITREPD_PORT / SITREPD_DATA_DIR。`;
}

function followUp(task: TaskState, options: string, compact: boolean) {
  const { task_id, project } = task;
  // A project name is untrusted report text. Never interpolate shell syntax,
  // terminal controls or Markdown delimiters into a copyable command.
  const safe = project && /^[\p{L}\p{M}\p{N} ._:+/-]+$/u.test(project);
  const title = compact && project && !safe ? encodedOption('project', project)
    : project ? option('project', safe ? project : '<原项目名>') : '';
  const command = (compact ? 'sitrepd start --prompt' : 'sitrepd start "<新目标>"') +
    title + option('parent-task', task_id) + (compact ? '' : ' --actor "<your-agent>" --next "<第一步>"') + options;
  return { parent_task: task_id, project: project ?? null, command, untrack_command: 'sitrepd untrack' + options };
}

function handoff(task: TaskState, options: string, compact: boolean) {
  const ref = idSchema.safeParse(task.pending_ask?.event_id);
  if (compact) {
    if (task.status === 'waiting' && !ref.success) throw new Error('待答任务缺少有效的提问 ID。');
    const action = task.status === 'waiting' ? 'answer' + option('ref', ref.data!) : 'progress';
    return `sitrepd ${action} --task=${task.task_id} --prompt${options}`;
  }
  const report = task.status === 'waiting'
    ? 'answer "<真实答复>"' + option('ref', ref.success ? ref.data : '<提问 ID>')
    : 'progress "<阶段进展>"';
  return `sitrepd ${report} --task=${task.task_id} --actor "<your-agent>" --next "<下一步>"${options}`;
}

function history(task: Task) {
  const index = new Map(task.events.map(event => [event.event_id, event]));
  const accepted = new Set<StoredEvent>();
  const dropped: StoredEvent[] = [];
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
      dropped.push(event);
      continue;
    }
    if (event.type === 'start' || event.type === 'problem' || event.type === 'ask') continue;
    if ((event.type === 'decision' || event.type === 'progress') && event.outcome !== 'adopted' &&
        (event.parent_id || event.subagent || (abandoned.has(event.event_id) && !continuing.has(event.event_id)))) continue;
    accepted.add(event);
  }
  return { index, accepted, dropped };
}

function recentEntry(event: StoredEvent, index: Map<string, StoredEvent>) {
  return { ...entry(event, index), subtopic: stage(event), ...('outcome' in event && { outcome: event.outcome }) };
}

function current(task: Task, index: Map<string, StoredEvent>, url: string, fromBinding: boolean,
                 context: Location | undefined, compact: boolean) {
  const { task_id, project, parent_task, status, version, goal, actor, updated_at, open_problems, pending_ask, next } = task;
  const subtopic = currentSubtopic(task) ?? '默认阶段';
  const active_subagents = Object.entries(task.subagent_states ?? {})
    // Older snapshots did not record the implicit adoption of a resolve.
    .filter(([, state]) => !state.outcome && index.get(state.event_id)?.type !== 'resolve')
    .map(([subagent, state]) => {
      const event = compact && index.get(state.event_id);
      return { subagent, ...state, ...(event && event.detail && { detail: shorten(event.detail, 300) }) };
    });
  const ended = status !== 'running' && status !== 'waiting';
  const options = locationOptions(context, compact);
  const blocker = (event: StoredEvent) => entry(event, index, compact ? 300 : undefined);
  return {
    task_id, project, parent_task, status, version, base_version: version, goal, actor, subtopic, updated_at, url,
    ended, follow_up_hint: ended && fromBinding ? followUp(task, options, compact) : null,
    service_hint: !compact && context && serviceHint(context) || undefined,
    handoff_command: ended ? null : handoff(task, options, compact),
    active_subagents, open_problems: open_problems.map(blocker), pending_ask: pending_ask && blocker(pending_ask),
    next,
  };
}

export function buildBrief(task: Task, url: string, fromBinding = false, context?: Location, full = false) {
  const { index, accepted, dropped } = history(task);
  const groups = new Map<string, ReturnType<typeof entry>[]>();
  const milestones: ReturnType<typeof entry>[] = [];
  for (const event of accepted) {
    const name = stage(event);
    if (!groups.has(name)) groups.set(name, []);
    const item = entry(event, index);
    groups.get(name)!.push(item);
    if (full || event.type === 'answer') continue;
    milestones.push(item);
    if (milestones.length > recentLimit) {
      const older = milestones.shift()!;
      const chars = Array.from(older.detail ?? '');
      if (chars.length > 240) older.detail = chars.slice(0, 240).join('') + '…';
    }
  }
  return {
    ...current(task, index, url, fromBinding, context, false),
    ...(!full && task.events.length > 30 && { notice }),
    adopted: Array.from(groups, ([subtopic, events]) => ({ subtopic, events })),
    dropped: dropped.map(event => deadEnd(event, index)),
    recent: task.events.slice(-recentLimit).filter(event => event.type !== 'start').map(event => recentEntry(event, index)),
  };
}

function conclusion(event: StoredEvent) {
  const evidence = 'evidence' in event && event.evidence;
  const text = evidence ? shorten(event.text, 60) + ' · 依据 ' + evidence : event.text;
  return shorten(text.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' '), 120);
}

export function buildCompactBrief(task: Task, url: string, fromBinding = false, context?: Location, limit = recentLimit) {
  const { index, accepted, dropped } = history(task);
  const stages = new Map<string, { subtopic: string; progress_count: number; resolved_count: number; latest: string }>();
  const milestones: StoredEvent[] = [];
  let count = 0;
  for (const event of task.events) {
    const name = stage(event);
    let rollup = stages.get(name);
    if (!rollup) {
      rollup = { subtopic: name, progress_count: 0, resolved_count: 0, latest: '' };
      stages.set(name, rollup);
    }
    if (event.type === 'resolve') rollup.resolved_count++;
    // Decisions on abandoned paths, unresolved work and Q&A must not evict
    // verified milestones when stages interleave.
    if (!accepted.has(event)) continue;
    rollup.latest = conclusion(event);
    if (event.type === 'answer') continue;
    rollup.progress_count++;
    count++;
    milestones.push(event);
    if (milestones.length > limit) milestones.shift();
  }
  const options = locationOptions(context, true);
  const id = task.task_id;
  const full_command = id.startsWith('-') ? `sitrepd resume --full${options} -- ${id}` : `sitrepd resume ${id} --full${options}`;
  return {
    mode: 'compact' as const, ...current(task, index, url, fromBinding, context, true),
    full_command, stage_summary: [...stages.values()],
    recent: milestones.map(event => recentEntry(event, index)), omitted_adopted: count - milestones.length,
    dropped: dropped.slice(-deadEndLimit).map(event => deadEnd(event, index, true)),
    omitted_dropped: Math.max(0, dropped.length - deadEndLimit),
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

type CompactBrief = ReturnType<typeof buildCompactBrief>;

function action(brief: CompactBrief) {
  const follow = brief.follow_up_hint;
  const command = follow?.command ?? brief.handoff_command ?? brief.full_command;
  const lines = [''];
  if (follow) lines.push('**绑定任务已结案。** 有新工作时创建关联任务，续报时使用返回的新任务 ID。');
  else if (brief.ended) lines.push('这是已结案任务的历史查询，可查看完整阶段记录。');
  else if (brief.status === 'waiting') lines.push('等待原会话的真实答复，收到后再由主 Agent 记录答复。');
  else lines.push('有实际进展时，记录本阶段的成果和验证结果。');
  if (!brief.ended || follow) {
    const content = follow ? '新目标' : brief.status === 'waiting' ? '用户的真实答复' : '阶段进展';
    lines.push(`运行后依次输入自己的身份、${content}和下一步，每项一行。`);
  }
  lines.push('', '```sh', command, '```', '');
  if (follow) lines.push(`若要停止追踪，运行 \`${follow.untrack_command}\`。`, '');
  return lines;
}

export function formatBrief(brief: ReturnType<typeof buildBrief> | CompactBrief): string {
  const lines = [`# 交接简报 · ${brief.task_id} · ${brief.status}`];
  if ('notice' in brief && brief.notice) lines.unshift('> ' + brief.notice, '');
  const compact = 'mode' in brief;
  if (!compact && brief.service_hint) lines.push('', '> ' + brief.service_hint);
  if (compact) lines.push(...action(brief));
  else if (brief.follow_up_hint) {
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
  );
  if (compact) {
    lines.push('', '## 各阶段概览（Stage Rollup）');
    for (const { subtopic, progress_count, resolved_count, latest } of brief.stage_summary) {
      lines.push(`- ${plain(subtopic)} · ${progress_count} 条进展 · 闭环 ${resolved_count} 处问题 · ${latest ? '最近 ' + plain(latest) : '暂无采纳结论'}`);
    }
    lines.push('', '## 最近进展详情（Recent Milestones）');
    for (const item of brief.recent) lines.push(`- ${plain(item.subtopic)} · ${line(item)}`);
    if (!brief.recent.length) lines.push('暂无');
    if (brief.omitted_adopted) {
      lines.push(`（已省略较早 ${brief.omitted_adopted} 条进展，需要完整记录请运行 \`${brief.full_command}\`）`);
    }
  } else {
    lines.push('', '## 阶段进展与已采纳结论（Adopted）');
    for (const { subtopic, events } of brief.adopted) {
      lines.push(`### ${plain(subtopic)}`);
      for (const event of events) lines.push('- ' + line(event));
    }
    if (!brief.adopted.length) lines.push('暂无');
  }
  lines.push('', '## ⚠️ 已试错排除的死胡同（Dropped Dead-Ends）');
  if (brief.dropped.length) lines.push('切勿重复尝试已被证伪的路线。');
  else lines.push('无');
  for (const item of brief.dropped) {
    const context = item.context.map(step => `${byline(step)} ${plain(step.text)} → `).join('');
    lines.push(`- ${plain(item.subtopic)} · ${context}${line(item)}`);
  }
  if (compact && brief.omitted_dropped) {
    lines.push(`（已省略较早 ${brief.omitted_dropped} 条失败路线，需要完整记录请运行 \`${brief.full_command}\`）`);
  }
  lines.push('', '## 🔴 未解决问题（Open Problems）');
  if (!brief.open_problems.length) lines.push('无');
  for (const item of brief.open_problems) lines.push(`- ${line(item)} · --parent ${item.event_id} / --ref ${item.event_id}`);
  if (brief.pending_ask) lines.push('', '## 待答问题', `- ${line(brief.pending_ask)} · --ref ${brief.pending_ask.event_id}`);
  if (brief.active_subagents.length) {
    lines.push('', '## 🤖 进行中的子代理分支（Active Sub-Agents）');
    for (const branch of brief.active_subagents) {
      const detail = branch.detail ? ' · ' + plain(branch.detail) : '';
      lines.push(`- ${byline(branch)} 【${plain(branch.subagent)}】 ${plain(branch.text)}${detail} · 下一步 ${plain(branch.next)}`);
    }
  }
  lines.push('', '## ▶ 当前下一步（Next）', brief.next ? plain(brief.next) : '任务已结束');
  return lines.join('\n');
}
