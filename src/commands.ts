import { relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { SitrepClient } from './client.js';
import { config } from './config.js';
import { ensureDaemon, getHealth, showDashboard, stopDaemon } from './daemon.js';
import { readPointer, type Pointer } from './workspace.js';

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
