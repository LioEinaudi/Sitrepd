import { randomBytes, randomInt } from 'node:crypto';
import { basename, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { SitrepClient, type Endpoint, type Task } from './client.js';
import { defaultConfig } from './config.js';
import { ensureDaemon, getHealth, showDashboard, stopDaemon, type Health } from './daemon.js';
import { actorSchema, AppError, assertMainControl, idSchema, parseEvent, type ReportEvent } from './protocol.js';
import { buildBrief, buildCompactBrief, currentSubtopic, formatBrief, serviceHint } from './resume.js';
import { build, version } from './version.js';
import { readPointer, syncSubtopic, writePointer, type Pointer } from './workspace.js';

const string = { type: 'string' } as const;
const flag = { type: 'boolean' } as const;
const location = { port: string, 'data-dir': string, workspace: string };
type Location = { port?: string; 'data-dir'?: string; workspace?: string };

function matchingPointer({ port, dataDir }: Endpoint, pointer?: Pointer) {
  return pointer?.port === port && !relative(dataDir, pointer.data_dir) ? pointer : undefined;
}

function connect(options: Location, pointer?: Pointer) {
  const defaults = defaultConfig();
  const port = Number(options.port ?? process.env.SITREPD_PORT ?? pointer?.port ?? defaults.port);
  const dir = options['data-dir'] ?? (process.env.SITREPD_DATA_DIR || pointer?.data_dir || defaults.dataDir);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !dir || options.workspace === '') {
    throw new Error('请指定有效的 --port、--data-dir 和 --workspace。');
  }
  const dataDir = resolve(dir);
  const client = new SitrepClient({ port, dataDir });
  return { client, binding: matchingPointer(client.endpoint, pointer) };
}

function taskList(tasks: Awaited<ReturnType<SitrepClient['list']>>) {
  for (const task of tasks) {
    const goal = task.goal.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').slice(0, 88);
    console.log(`${task.task_id}  ${task.status}  v${task.version}  ${goal}`);
  }
}

function validId(id: string) {
  if (!idSchema.safeParse(id).success) throw new Error('无效的 task_id。');
  return id;
}

function pinnedTask(explicit?: string) {
  if (explicit !== undefined) return validId(explicit);
  const id = process.env.SITREPD_TASK;
  if (id !== undefined && !idSchema.safeParse(id).success) throw new Error('SITREPD_TASK 不是有效的 task_id。');
  return id;
}

function bind(workspace: string, client: SitrepClient, task_id: string, actor: string, subtopic?: string, project?: string) {
  if (!actorSchema.safeParse(actor).success || !actorSchema.optional().safeParse(subtopic).success) {
    throw new Error('--actor 和 --subtopic 须为非空短文本，最多 64 个字符。');
  }
  writePointer(workspace, { task_id, port: client.endpoint.port, data_dir: client.endpoint.dataDir, actor, subtopic, project });
}

function localBinding(workspace: string, client: SitrepClient) {
  // A checkout may supply defaults only after the service is chosen.
  try {
    return matchingPointer(client.endpoint, readPointer(workspace));
  } catch {
    // An invalid pointer cannot supply metadata. writePointer still checks privacy.
    return undefined;
  }
}

async function defaultProject(binding: Pointer | undefined, client: SitrepClient, retryTask?: string) {
  // Retrying an explicit start can happen after the workspace was rebound.
  // Use its original project (including no project) without loading its history.
  if (retryTask) {
    try {
      return (await client.get(retryTask, Number.MAX_SAFE_INTEGER)).project;
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== 'TASK_NOT_FOUND') throw error;
    }
  }
  return binding?.project;
}

async function warnRebind(client: SitrepClient, oldId: string) {
  try {
    const { status } = await client.get(oldId, Number.MAX_SAFE_INTEGER);
    if (status === 'running' || status === 'waiting') {
      console.log(`⚠ 工作区原任务 ${oldId} 仍为 ${status}，将更新绑定。并行启动请用 start --no-bind 保留原任务。`);
    }
  } catch (error) {
    // A missing task (e.g. after restore) must not block a successful start.
    if (!(error instanceof AppError && error.code === 'TASK_NOT_FOUND')) {
      console.log(`⚠ 无法确认原任务 ${oldId} 状态。并行启动请用 start --no-bind 保留原绑定。`);
    }
  }
}

function newTask(workspace: string) {
  const name = basename(resolve(workspace)).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[._-]+|[._-]+$/g, '');
  return (name.slice(0, 110) || 'task') + '-' + randomBytes(3).toString('hex');
}

function reportStage(task: Task) {
  // A legacy session ID can be 128 characters, twice the subtopic limit.
  const phase = currentSubtopic(task);
  return actorSchema.safeParse(phase).success ? phase : undefined;
}

async function submit(client: SitrepClient, event: ReportEvent, automatic: boolean, inheritStage: boolean) {
  for (let conflicts = 0; ; conflicts++) {
    try {
      return await client.report(event);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      if (error.code === 'DELIVERY_UNCONFIRMED') {
        throw new Error(`${error.code} · ${error.message} --task ${event.task_id} --event-id ${event.event_id} --base-version ${event.base_version}`);
      }
      if (!automatic || conflicts >= 2 || error.status !== 409 || error.code !== 'VERSION_CONFLICT') throw error;
      // This response confirms the event was not inserted. Stagger writers
      // before refreshing so simultaneous sub-agents don't retry in lockstep.
      await delay(randomInt(15, 90) * (conflicts + 1));
      const state = await client.get(event.task_id, Number.MAX_SAFE_INTEGER);
      event = parseEvent({ ...event, base_version: state.version,
        subtopic: inheritStage ? reportStage(state) ?? event.subtopic : event.subtopic });
    }
  }
}

// Keep a single iterator so answers piped together are not lost between prompts.
// Read all three values before opening a connection or starting a daemon.
async function promptReport(type: ReportEvent['type']) {
  const input = createInterface({ input: process.stdin, output: process.stderr, crlfDelay: Infinity,
    terminal: !!process.stdin.isTTY && !!process.stderr.isTTY });
  const lines = input[Symbol.asyncIterator]();
  async function read(label: string) {
    if (process.stdin.isTTY) process.stderr.write(label + ' > ');
    const line = await lines.next();
    if (line.done || !line.value.trim()) throw new Error(`--prompt 缺少${label}，未提交。`);
    return line.value;
  }
  try {
    const actor = await read('上报者');
    const text = await read(type === 'answer' ? '用户的真实答复' : type === 'start' ? '新目标' : '阶段进展');
    const next = await read(type === 'start' ? '第一步' : '下一步');
    return { actor, text, next };
  } finally {
    input.close();
  }
}

export async function report(type: ReportEvent['type'], args: string[]) {
  const start = type === 'start';
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    ...location, task: string, actor: string, subtopic: string, detail: string, files: string,
    'base-version': string, 'event-id': string, parent: string, subagent: string, outcome: string,
    next: string, ref: string, evidence: string, result: string,
    ...((start || type === 'progress' || type === 'answer') && { prompt: flag }),
    ...(start && { open: flag, 'no-open': flag, 'no-bind': flag, project: string, 'parent-task': string }),
  } });
  if (values.prompt) {
    if (positionals.length || values.actor !== undefined || values.next !== undefined) {
      throw new Error('--prompt 不能同时指定文本、--actor 或 --next。');
    }
    const result = await promptReport(type);
    values.actor = result.actor;
    positionals.push(result.text);
    values.next = result.next;
  }
  const { workspace = process.cwd(), task, actor, subtopic, files, parent, prompt,
    'event-id': requestedId, 'base-version': pinned, port, 'data-dir': dataDir,
    open, 'no-open': noOpen, 'no-bind': noBind, 'parent-task': parentTask, ...fields } = values;
  if (positionals.length !== 1 || (open && noOpen)) throw new Error('请提供一段文本，--open 与 --no-open 互斥。');
  if (pinned !== undefined && (!/^\d+$/.test(pinned) || (start && Number(pinned) !== 0))) {
    throw new Error('--base-version 必须为非负整数，start 只能使用版本 0。');
  }
  // A session pin identifies existing work, never a new task or a retry of start.
  const target = start && task === undefined ? undefined : pinnedTask(task);
  if (fields.subagent !== undefined && target === undefined) {
    throw new Error('子 Agent 上报必须明确传入 --task <id> 或设置 SITREPD_TASK，不能依赖工作区指针。');
  }
  assertMainControl({ type, subagent: fields.subagent });
  // A task ID is unique only inside a service. Pinning an ID must never
  // redirect the request to the endpoint or identity of another checkout user.
  const { client, binding } = connect({ port, 'data-dir': dataDir, workspace },
    !start && target === undefined ? readPointer(workspace) : undefined);
  const task_id = target ?? (start ? newTask(workspace) : binding?.task_id);
  if (task_id === undefined) throw new Error('请提供 --task、设置 SITREPD_TASK，或先用 sitrepd use <task_id> 绑定工作区。');
  const sync = !start && !fields.subagent && subtopic !== undefined;
  const phaseBinding = sync ? binding ?? localBinding(workspace, client) : undefined;
  if (type === 'finish') fields.result ??= 'done';
  if (!start && !await getHealth(client.endpoint)) throw new Error('服务离线，请先执行 sitrepd up。');
  const automatic = !start && pinned === undefined;
  const state = !start && (requestedId !== undefined || automatic || subtopic === undefined)
    ? await client.get(task_id, requestedId !== undefined ? 0 : Number.MAX_SAFE_INTEGER) : undefined;
  // An explicit event ID may recover a lost receipt after the main stage
  // changed. Keep the original defaults, including an absent subtopic.
  const original = state?.events.find(event => event.event_id === requestedId);
  const base_version = Number(pinned ?? original?.base_version ?? state?.version ?? 0);
  const phase = state && reportStage(state);
  const payload = {
    v: 1, type, task_id, text: positionals[0], actor: actor ?? original?.actor ?? binding?.actor ?? 'agent',
    subtopic: subtopic ?? (original ? original.subtopic : phase ?? binding?.subtopic),
    files: files?.split(',').map(name => name.trim()),
    ...(parent !== undefined && { parent_id: parent }),
    ...(parentTask !== undefined && { parent_task: parentTask }), ...fields,
  };
  const event_id = requestedId ?? 'e' + String(base_version + 1).padStart(2, '0') + '-' + randomBytes(5).toString('hex');
  let event = parseEvent({ ...payload, event_id, base_version });
  const previous = start ? localBinding(workspace, client) : undefined;
  if (event.type === 'start') {
    await ensureDaemon(client.endpoint);
    if (!event.project) {
      const project = await defaultProject(previous, client, requestedId && target);
      if (project) event = parseEvent({ ...event, project });
    }
  }
  const ack = await submit(client, event, automatic, subtopic === undefined);
  console.log(JSON.stringify(ack));
  if (event.type === 'start') {
    if (noBind) {
      console.log(`未修改工作区绑定，后续上报请使用 --task${task_id.startsWith('-') ? '=' : ' '}${task_id}。`);
    } else {
      if (previous && previous.task_id !== task_id) await warnRebind(client, previous.task_id);
      try {
        bind(workspace, client, task_id, event.actor, event.subtopic, event.project);
      } catch (error) {
        throw new Error(`任务已创建，工作区绑定失败。${(error as Error).message} 请用 sitrepd use ${task_id} 重新绑定。`);
      }
    }
    const pin = process.env.SITREPD_TASK;
    if (pin !== undefined && pin !== task_id) {
      const old = idSchema.safeParse(pin).success ? pin : '（无效值）';
      console.log(`提示：当前环境变量 SITREPD_TASK=${old} 仍指向旧任务，后续上报请更新为 SITREPD_TASK=${task_id} 或显式传 --task=${task_id}。`);
    } else {
      console.log(`跨 Agent 接力时每次上报请固定 --task=${task_id}，或在当前会话设置 SITREPD_TASK=${task_id}。`);
    }
    const hint = serviceHint(client.endpoint);
    if (hint) console.log(hint);
    showDashboard(client.dashboard(task_id), !!open);
  } else if (phaseBinding?.task_id === task_id && subtopic !== undefined && !ack.duplicate) {
    try {
      syncSubtopic(workspace, phaseBinding, subtopic);
    } catch (error) {
      console.error(`简报已送达，工作区阶段未同步。${(error as Error).message}`);
    }
  }
}

export async function handoff(command: 'use' | 'resume' | 'brief', args: string[]) {
  const use = command === 'use';
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    ...location, actor: string, subtopic: string, json: flag, compact: flag, full: flag, recent: string,
  } });
  const compact = values.compact || values.recent !== undefined;
  if (values.recent !== undefined && !/^(?:[1-9]|1\d|20)$/.test(values.recent)) {
    throw new Error('--recent 必须为 1–20 的正整数。');
  }
  if (compact && values.full) throw new Error('--full 与 --compact 或 --recent 互斥。');
  if (positionals.length > 1 || (use && (!positionals.length || values.json || compact || values.full)) ||
      (!use && (values.actor !== undefined || values.subtopic !== undefined))) {
    throw new Error('用法 sitrepd use <task_id> 或 sitrepd resume [task_id] [--compact [--recent N] | --full] [--json]');
  }
  const workspace = values.workspace ?? process.cwd();
  const target = pinnedTask(positionals[0]);
  let pointer: Pointer | undefined;
  try {
    pointer = readPointer(workspace);
  } catch (error) {
    if (!use) throw error; // Explicit use can repair an invalid binding.
  }
  const { client } = connect(values, use || target === undefined ? pointer : undefined);
  const binding = matchingPointer(client.endpoint, pointer);
  // A read can succeed by port alone, but a generated write command must
  // point to the same service's credentials, even with no workspace binding.
  if ((compact || use || binding || values['data-dir'] !== undefined) && !await getHealth(client.endpoint)) {
    throw new Error('服务离线，请先执行 sitrepd up。');
  }
  let id = target ?? binding?.task_id;
  if (id === undefined) {
    const tasks = await client.list();
    const active = tasks.filter(t => t.status === 'running' || t.status === 'waiting');
    if (active.length !== 1) {
      const choices = active.length ? active : tasks;
      if (values.json) return console.log(JSON.stringify({ tasks: choices }));
      console.log('请用 sitrepd resume <task_id> 指定任务。');
      return taskList(choices);
    }
    id = active[0].task_id;
  }
  const task = await client.get(validId(id));
  if (use) {
    bind(workspace, client, id, values.actor ?? task.actor, values.subtopic ?? reportStage(task), task.project);
    return console.log(`已绑定 ${id} · ${task.status}\n${client.dashboard(id)}`);
  }
  // An explicit ID is a historical lookup, even when it matches the binding.
  const fromBinding = !positionals.length && binding?.task_id === id;
  const context = { ...client.endpoint, workspace: compact && fromBinding ? workspace : values.workspace };
  const brief = compact
    ? buildCompactBrief(task, client.dashboard(id), fromBinding, context, Number(values.recent ?? 5))
    : buildBrief(task, client.dashboard(id), fromBinding, context, values.full);
  console.log(values.json ? JSON.stringify(brief) : formatBrief(brief));
}

function printHealth(info: Health) {
  const label = (value?: string) => value?.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').slice(0, 128) || '未知';
  console.log(`sitrepd 在线 · PID ${info.pid} · 版本 ${label(info.version)} (${label(info.build)})`);
  if (info.version !== version || info.build !== build) {
    console.log(`⚠ 守护进程版本或构建指纹与 CLI ${version} (${build}) 不一致，请使用相同的端口和数据目录执行 sitrepd restart。`);
  }
}

export async function manage(command: 'up' | 'restart' | 'down' | 'status', args: string[]) {
  const start = command === 'up' || command === 'restart';
  const { values } = parseArgs({ args, options: {
    ...location, ...(start && { open: flag, 'no-open': flag, 'stale-seconds': string }),
  } });
  // A checkout can select what status displays, never a daemon to start or stop.
  const pointer = command === 'status' ? readPointer(values.workspace ?? process.cwd()) : undefined;
  const { client, binding } = connect(values, pointer);
  const { port, dataDir } = client.endpoint;
  if (start) {
    const staleSeconds = Number(values['stale-seconds'] ?? 1800);
    if (!Number.isSafeInteger(staleSeconds) || staleSeconds < 1 || (values.open && values['no-open'])) {
      throw new Error('--stale-seconds 须为正整数，--open 和 --no-open 互斥。');
    }
    if (command === 'restart' && await getHealth(client.endpoint)) await stopDaemon(client.endpoint);
    const info = await ensureDaemon({ port, dataDir, staleSeconds });
    printHealth(info);
    return showDashboard(client.url, !!values.open);
  }
  if (command === 'down') {
    await stopDaemon(client.endpoint);
    return console.log('sitrepd 已离线 · ' + client.url);
  }
  const info = await getHealth(client.endpoint);
  if (info) printHealth(info);
  else console.log('sitrepd 离线');
  console.log(`端口 ${port} · ${client.url}\n数据目录 ${dataDir}`);
  if (!info) return;
  const tasks = await client.list();
  const current = tasks.find(t => t.task_id === binding?.task_id);
  console.log('工作区任务 ' + (current ? current.task_id + ' · ' + current.status : '无'));
  console.log('最近任务');
  taskList(tasks.slice(0, 10));
}
