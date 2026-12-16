import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { readToken } from './config.js';

type Target = { port: number; dataDir: string };
const state = z.object({
  pid: z.number().int().positive().max(0x7fffffff),
  port: z.number().int().min(1).max(65535),
  data_dir: z.string().refine(isAbsolute),
  started_at: z.string().datetime(),
});
const health = state.extend({ ok: z.literal(true), instance: z.string().uuid() });
export type Health = z.infer<typeof health>;

function readState(file: string) {
  try {
    return state.parse(JSON.parse(readFileSync(file, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error('无法读取 daemon.json，请检查数据目录和守护进程状态。');
  }
}

// Called synchronously after listen, before accepting a health check. Never
// replace another process's record, even on simultaneous starts on two ports.
export function registerDaemon({ port, dataDir }: Target, started_at: string) {
  const file = join(dataDir, 'daemon.json');
  const record = { pid: process.pid, port, data_dir: dataDir, started_at };
  writeFileSync(file, JSON.stringify(record) + '\n', { flag: 'wx', mode: 0o600 });
  process.once('exit', () => {
    const owner = readState(file);
    if (owner?.pid === process.pid && owner.started_at === started_at) unlinkSync(file);
  });
}

export async function getHealth({ port, dataDir }: Target, timeout = 1200): Promise<Health | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      redirect: 'error', signal: AbortSignal.timeout(timeout),
    });
    if (res.ok) {
      const info = health.parse(await res.json());
      if (info.port === port && !relative(info.data_dir, dataDir)) return info;
    }
  } catch (error) {
    if (((error as Error).cause as NodeJS.ErrnoException)?.code === 'ECONNREFUSED') return null;
  }
  throw new Error(`端口 ${port} 已占用或服务与数据目录不匹配，请检查 --data-dir 或改用 --port。`);
}

// Signal zero checks only the recorded PID. It cannot terminate a process,
// even if a stale record happens to point to an unrelated application.
function hasExited(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function launch({ port, dataDir, staleSeconds }: Target & { staleSeconds?: number }) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const args = [fileURLToPath(new URL('./main.js', import.meta.url)),
    '--port', String(port), '--data-dir', dataDir, '--daemon'];
  if (staleSeconds !== undefined) args.push('--stale-seconds', String(staleSeconds));
  const fd = openSync(join(dataDir, 'daemon.log'), 'a', 0o600);
  try {
    const child = spawn(process.execPath, args, {
      detached: true, windowsHide: true, stdio: ['ignore', fd, fd],
    });
    child.unref();
    return child;
  } finally {
    closeSync(fd);
  }
}

export async function ensureDaemon({ port, dataDir, staleSeconds }: Target & { staleSeconds?: number }): Promise<Health> {
  const target = { port, dataDir: resolve(dataDir) };
  const online = await getHealth(target);
  if (online) return online;

  const file = join(target.dataDir, 'daemon.json');
  const prior = readState(file);
  if (prior) {
    if (relative(prior.data_dir, target.dataDir)) throw new Error('daemon.json 数据目录不匹配。');
    if (hasExited(prior.pid)) {
      const owner = readState(file);
      if (owner?.pid === prior.pid && owner.started_at === prior.started_at) {
        try { unlinkSync(file); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
    } else if (prior.port !== port) {
      throw new Error(`该数据目录已在使用中，请改用 --port ${prior.port} 或指定其他 --data-dir。`);
    }
  }
  const child = launch({ ...target, staleSeconds });
  let failed = false;
  child.once('error', () => { failed = true; });
  const deadline = Date.now() + 5000;
  // Don't return another caller's success until our own child has exited.
  // Otherwise a slow contender might bind *after* a subsequent down returns.
  while (Date.now() < deadline) {
    const info = await getHealth(target, Math.max(1, deadline - Date.now()));
    const exited = failed || child.exitCode !== null || child.signalCode !== null;
    if (info && (info.pid === child.pid || exited)) return info;
    if (exited) break;
    const remaining = deadline - Date.now();
    if (remaining > 0) await delay(Math.min(60, remaining));
  }
  throw new Error(`无法启动守护进程，请检查 --port、--data-dir 和 ${join(dataDir, 'daemon.log')}。`);
}

export async function stopDaemon({ port, dataDir }: Target): Promise<void> {
  const file = join(dataDir, 'daemon.json');
  const owner = readState(file);
  const info = await getHealth({ port, dataDir });
  if (!owner && !info) return;
  if (!owner || owner.port !== port || relative(owner.data_dir, dataDir) ||
      !info || info.pid !== owner.pid || info.started_at !== owner.started_at) {
    throw new Error('daemon.json 与在线服务的 PID、端口或数据目录不匹配，拒绝停止。');
  }
  const response = await fetch(`http://127.0.0.1:${port}/api/shutdown`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(2000),
    headers: { authorization: 'Bearer ' + readToken(dataDir), 'x-sitrepd-instance': info.instance },
  });
  if (!response.ok || (await response.json()).instance !== info.instance) {
    throw new Error('服务拒绝停止，请核对实例与凭据。');
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    await delay(50);
    if (readState(file)?.pid !== owner.pid) return;
  }
  throw new Error('等待守护进程退出超时，请检查 daemon.json 与 daemon.log。');
}

export function showDashboard(url: string, open: boolean) {
  console.log(url);
  const remote = ['SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY'].some(key => process.env[key] !== undefined);
  const desktop = process.platform === 'win32' || process.platform === 'darwin' ||
    process.env.DISPLAY || process.env.WAYLAND_DISPLAY;
  if (remote || !desktop) {
    const port = new URL(url).port || '80';
    let user = '<user>';
    try { user = userInfo().username; } catch { /* Containers may have no passwd entry. */ }
    console.log(`ssh -N -L 127.0.0.1:${port}:127.0.0.1:${port} ${user}@${hostname()}`);
    return;
  }
  if (!open) return;
  // cmd's start is a shell builtin. Only pass a generated loopback URL.
  if (!/^http:\/\/127\.0\.0\.1(:\d+)?\/(\?task=[A-Za-z0-9._:%-]+)?$/.test(url)) return;
  const win = process.platform === 'win32';
  const opener = win ? 'cmd.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = win ? ['/d', '/c', 'start', '""', url] : [url];
  const child = spawn(opener, args, {
    detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: win,
  });
  child.on('error', () => { /* The printed URL remains available. */ });
  child.unref();
}
