import { relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { SitrepClient } from './client.js';
import { config } from './config.js';
import { ensureDaemon, getHealth, showDashboard, stopDaemon } from './daemon.js';
import { actorSchema, idSchema } from './protocol.js';
import { buildBrief, formatBrief } from './resume.js';
import { readPointer, writePointer, type Pointer } from './workspace.js';

const string = { type: 'string' } as const;
const flag = { type: 'boolean' } as const;
const location = { port: string, 'data-dir': string, workspace: string };
type Location = { port?: string; 'data-dir'?: string; workspace?: string };

function connect(options: Location, pointer?: Pointer) {
  const defaults = config();
  const port = Number(options.port ?? process.env.SITREPD_PORT ?? pointer?.port ?? defaults.port);
  const dir = options['data-dir'] ?? (process.env.SITREPD_DATA_DIR || pointer?.data_dir || defaults.dataDir);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !dir || options.workspace === '') {
    throw new Error('请指定有效的 --port、--data-dir 和 --workspace。');
  }
  const dataDir = resolve(dir);
  const binding = pointer?.port === port && !relative(dataDir, pointer.data_dir) ? pointer : undefined;
  return { client: new SitrepClient({ port, dataDir }), binding };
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

function bind(workspace: string, client: SitrepClient, task_id: string, actor: string, subtopic?: string) {
  if (!actorSchema.safeParse(actor).success || !actorSchema.optional().safeParse(subtopic).success) {
    throw new Error('--actor 和 --subtopic 须为非空短文本，最多 64 个字符。');
  }
  writePointer(workspace, { task_id, port: client.endpoint.port, data_dir: client.endpoint.dataDir, actor, subtopic });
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
    const topic = task.last_event.subtopic ?? task.last_event.session;
    bind(workspace, client, id, values.actor ?? task.actor, values.subtopic ?? topic);
    return console.log(`已绑定 ${id} · ${task.status}\n${client.dashboard(id)}`);
  }
  const brief = buildBrief(task, client.dashboard(id));
  console.log(values.json ? JSON.stringify(brief) : formatBrief(brief));
}

export async function manage(command: 'up' | 'down' | 'status', args: string[]) {
  const { values } = parseArgs({ args, options: {
    ...location, ...(command === 'up' && { open: flag, 'no-open': flag, 'stale-seconds': string }),
  } });
  // A checkout can select what status displays, never a daemon to start or stop.
  const pointer = command === 'status' ? readPointer(values.workspace ?? process.cwd()) : undefined;
  const { client, binding } = connect(values, pointer);
  const { port, dataDir } = client.endpoint;
  if (command === 'up') {
    const staleSeconds = Number(values['stale-seconds'] ?? 1800);
    if (!Number.isSafeInteger(staleSeconds) || staleSeconds < 1 || (values.open && values['no-open'])) {
      throw new Error('--stale-seconds 须为正整数，--open 和 --no-open 互斥。');
    }
    const info = await ensureDaemon({ port, dataDir, staleSeconds });
    console.log('sitrepd 在线 · PID ' + info.pid);
    return showDashboard(client.url, !!values.open);
  }
  if (command === 'down') {
    await stopDaemon(client.endpoint);
    return console.log('sitrepd 已离线 · ' + client.url);
  }
  const info = await getHealth(client.endpoint);
  console.log(info ? 'sitrepd 在线 · PID ' + info.pid : 'sitrepd 离线');
  console.log(`端口 ${port} · ${client.url}\n数据目录 ${dataDir}`);
  if (!info) return;
  const tasks = await client.list();
  const current = tasks.find(t => t.task_id === binding?.task_id);
  console.log('工作区任务 ' + (current ? current.task_id + ' · ' + current.status : '无'));
  console.log('最近任务');
  taskList(tasks.slice(0, 10));
}
