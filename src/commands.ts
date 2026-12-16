import { randomBytes, randomInt } from 'node:crypto';
import { basename, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { SitrepClient, type Endpoint } from './client.js';
import { config } from './config.js';
import { ensureDaemon, getHealth, showDashboard, stopDaemon, type Health } from './daemon.js';
import { actorSchema, AppError, idSchema, parseEvent, type ReportEvent } from './protocol.js';
import { buildBrief, formatBrief } from './resume.js';
import { version } from './version.js';
import { readPointer, writePointer, type Pointer } from './workspace.js';

const string = { type: 'string' } as const;
const flag = { type: 'boolean' } as const;
const location = { port: string, 'data-dir': string, workspace: string };
type Location = { port?: string; 'data-dir'?: string; workspace?: string };

function matchingPointer({ port, dataDir }: Endpoint, pointer?: Pointer) {
  return pointer?.port === port && !relative(dataDir, pointer.data_dir) ? pointer : undefined;
}

function connect(options: Location, pointer?: Pointer) {
  const defaults = config();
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

function bind(workspace: string, client: SitrepClient, task_id: string, actor: string, subtopic?: string, project?: string) {
  if (!actorSchema.safeParse(actor).success || !actorSchema.optional().safeParse(subtopic).success) {
    throw new Error('--actor 和 --subtopic 须为非空短文本，最多 64 个字符。');
  }
  writePointer(workspace, { task_id, port: client.endpoint.port, data_dir: client.endpoint.dataDir, actor, subtopic, project });
}

async function defaultProject(workspace: string, client: SitrepClient, retryTask?: string) {
  // Retrying an explicit start can happen after the workspace was rebound.
  // Use its original project (including no project) without loading its history.
  if (retryTask) {
    try {
      return (await client.get(retryTask, Number.MAX_SAFE_INTEGER)).project;
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== 'TASK_NOT_FOUND') throw error;
    }
  }
  // A checkout can supply a default project only after the service is chosen.
  try {
    return matchingPointer(client.endpoint, readPointer(workspace))?.project;
  } catch {
    // A fresh start may replace a malformed binding. writePointer still checks privacy.
    return undefined;
  }
}

function newTask(workspace: string) {
  const name = basename(resolve(workspace)).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[._-]+|[._-]+$/g, '');
  return (name.slice(0, 110) || 'task') + '-' + randomBytes(3).toString('hex');
}

async function currentVersion(client: SitrepClient, taskId: string, eventId?: string) {
  // With an explicit ID, a later invocation may be recovering a lost ack.
  // Recover the original base and let the server compare the whole payload.
  const task = await client.get(taskId, eventId ? 0 : Number.MAX_SAFE_INTEGER);
  return task.events.find(event => event.event_id === eventId)?.base_version ?? task.version;
}

async function submit(client: SitrepClient, event: ReportEvent, automatic: boolean) {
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
      event = parseEvent({ ...event, base_version: state.version });
    }
  }
}

export async function report(type: ReportEvent['type'], args: string[]) {
  const start = type === 'start';
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    ...location, task: string, actor: string, subtopic: string, detail: string, files: string,
    'base-version': string, 'event-id': string, parent: string, subagent: string, outcome: string,
    next: string, ref: string, evidence: string, result: string,
    ...(start && { open: flag, 'no-open': flag, project: string, 'parent-task': string }),
  } });
  const { workspace = process.cwd(), task, actor, subtopic, files, parent,
    'event-id': requestedId, 'base-version': pinned, port, 'data-dir': dataDir,
    open, 'no-open': noOpen, 'parent-task': parentTask, ...fields } = values;
  if (positionals.length !== 1 || (open && noOpen)) throw new Error('请提供一段文本，--open 与 --no-open 互斥。');
  if (pinned !== undefined && (!/^\d+$/.test(pinned) || (start && Number(pinned) !== 0))) {
    throw new Error('--base-version 必须为非负整数，start 只能使用版本 0。');
  }
  const { client, binding } = connect({ port, 'data-dir': dataDir, workspace }, start ? undefined : readPointer(workspace));
  const task_id = task ?? (start ? newTask(workspace) : binding?.task_id);
  if (task_id === undefined) throw new Error('请提供 --task，或先用 sitrepd use <task_id> 绑定工作区。');
  const defaults = binding?.task_id === task_id ? binding : undefined;
  if (type === 'finish') fields.result ??= 'done';
  const payload = {
    v: 1, type, task_id: validId(task_id), text: positionals[0], actor: actor ?? defaults?.actor ?? 'agent',
    subtopic: subtopic ?? defaults?.subtopic, files: files?.split(',').map(name => name.trim()),
    ...(parent !== undefined && { parent_id: parent }),
    ...(parentTask !== undefined && { parent_task: parentTask }), ...fields,
  };
  if (!start && !await getHealth(client.endpoint)) throw new Error('服务离线，请先执行 sitrepd up。');
  const automatic = !start && pinned === undefined;
  const base_version = automatic ? await currentVersion(client, task_id, requestedId) : Number(pinned ?? 0);
  const event_id = requestedId ?? 'e' + String(base_version + 1).padStart(2, '0') + '-' + randomBytes(5).toString('hex');
  let event = parseEvent({ ...payload, event_id, base_version });
  if (event.type === 'start') {
    await ensureDaemon(client.endpoint);
    if (!event.project) {
      const project = await defaultProject(workspace, client, requestedId && task);
      if (project) event = parseEvent({ ...event, project });
    }
  }
  const ack = await submit(client, event, automatic);
  console.log(JSON.stringify(ack));
  if (event.type === 'start') {
    try {
      bind(workspace, client, task_id, event.actor, event.subtopic, event.project);
    } catch (error) {
      throw new Error(`任务已创建，工作区绑定失败。${(error as Error).message} 请用 sitrepd use ${task_id} 重新绑定。`);
    }
    showDashboard(client.dashboard(task_id), !!open);
  }
}

export async function handoff(command: 'use' | 'resume' | 'brief', args: string[]) {
  const use = command === 'use';
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    ...location, actor: string, subtopic: string, json: flag,
  } });
  if (positionals.length > 1 || (use && (!positionals.length || values.json)) ||
      (!use && (values.actor !== undefined || values.subtopic !== undefined))) {
    throw new Error('用法 sitrepd use <task_id> 或 sitrepd resume [task_id] [--json]');
  }
  const workspace = values.workspace ?? process.cwd();
  let pointer: Pointer | undefined;
  try {
    pointer = readPointer(workspace);
  } catch (error) {
    if (!use) throw error; // Explicit use can repair an invalid binding.
  }
  const { client, binding } = connect(values, pointer);
  if ((use || binding || values['data-dir'] !== undefined) && !await getHealth(client.endpoint)) {
    throw new Error('服务离线，请先执行 sitrepd up。');
  }
  let id = positionals[0] ?? binding?.task_id;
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
    // Legacy session IDs allow 128 characters. Don't turn a long valid ID
    // into an invalid subtopic when binding an older v1 task.
    const { subtopic, session } = task.last_event;
    const topic = subtopic ?? (actorSchema.safeParse(session).success ? session : undefined);
    bind(workspace, client, id, values.actor ?? task.actor, values.subtopic ?? topic, task.project);
    return console.log(`已绑定 ${id} · ${task.status}\n${client.dashboard(id)}`);
  }
  // An explicit ID is a historical lookup, even when it matches the binding.
  const fromBinding = !positionals.length && binding?.task_id === id;
  const brief = buildBrief(task, client.dashboard(id), fromBinding);
  console.log(values.json ? JSON.stringify(brief) : formatBrief(brief));
}

function printHealth(info: Health) {
  const running = info.version?.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').slice(0, 128) || '未知';
  console.log(`sitrepd 在线 · PID ${info.pid} · 版本 ${running}`);
  if (info.version !== version) {
    console.log(`⚠ 守护进程版本与 CLI ${version} 不一致，请使用相同的端口和数据目录执行 sitrepd restart。`);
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
