import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import type { Receipt, StoredEvent, TaskState, TaskSummary } from '../web/types.js';

export const cliName = 'sitrepd';
export const executable = resolve(process.env.SITREPD_BIN ||
  'rust/target/release/sitrepd' + (process.platform === 'win32' ? '.exe' : ''));
type Endpoint = { port: number; dataDir: string };
interface Health {
  ok: boolean;
  pid: number;
  data_dir: string;
  port: number;
  instance: string;
  started_at: string;
  version: string;
  build: string;
}

export function readToken(dataDir: string) {
  return readFileSync(join(dataDir, 'write.token'), 'utf8').trim();
}

function base(port: number) {
  if (!port || port === 4317) throw new Error('Expected an isolated test port');
  return 'http://127.0.0.1:' + port + '/';
}

export async function getHealth({ port, dataDir }: Endpoint): Promise<Health | null> {
  try {
    const response = await fetch(base(port) + 'api/health', {
      signal: AbortSignal.timeout(5000), redirect: 'error', headers: { connection: 'close' },
    });
    const health: Health = await response.json();
    if (!response.ok || !health.ok || health.data_dir !== dataDir || health.port !== port) {
      throw new Error('Unexpected health response');
    }
    return health;
  } catch (error) {
    if ((error as { cause?: NodeJS.ErrnoException }).cause?.code === 'ECONNREFUSED') return null;
    throw error;
  }
}

function isolatedEnv(dir: string) {
  return { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    HOME: dir, USERPROFILE: dir, TEMP: dir, TMP: dir, TMPDIR: dir };
}

export async function stopDaemon({ port, dataDir }: Endpoint) {
  base(port);
  await promisify(execFile)(executable, ['down', '--port', String(port), '--data-dir', dataDir],
    { cwd: dataDir, windowsHide: true, env: isolatedEnv(dataDir), timeout: 15000 });
}

// Thin HTTP probe. All validation, mutation, recovery and retries are exercised in the binary.
export class TestClient {
  readonly url: string;
  constructor(readonly endpoint: Endpoint) {
    this.url = base(endpoint.port);
  }

  dashboard(id: string) {
    return this.url + '?task=' + encodeURIComponent(id);
  }

  private async request<T>(path: string, event?: object): Promise<T> {
    const response = await fetch(this.url + path, {
      signal: AbortSignal.timeout(15000), redirect: 'error',
      ...(event && {
        method: 'POST', body: JSON.stringify(event),
        headers: { authorization: 'Bearer ' + readToken(this.endpoint.dataDir), 'content-type': 'application/json' },
      }),
    });
    const body = await response.json();
    if (!response.ok) {
      throw Object.assign(new Error(body.error.message), { status: response.status, ...body.error });
    }
    return body;
  }

  async list() {
    return (await this.request<{ tasks: TaskSummary[] }>('api/tasks')).tasks;
  }

  get(id: string, afterSeq?: number) {
    const cursor = afterSeq === undefined ? '' : '?after_seq=' + afterSeq;
    return this.request<TaskState & { events: StoredEvent[] }>('api/tasks/' + encodeURIComponent(id) + cursor);
  }

  report(event: object) {
    return this.request<Receipt>('api/events', event);
  }
}

export async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  await new Promise<void>(resolve => probe.close(() => resolve()));
  if (!address || typeof address === 'string') throw new Error('Missing port');
  return address.port;
}

export async function startService(options: { dataDir: string; port?: number; demo?: boolean; staleSeconds?: number }) {
  const { dataDir, demo, staleSeconds = 1800 } = options;
  const port = options.port || await freePort();
  base(port);
  await mkdir(dataDir, { recursive: true });
  const child = spawn(executable, ['serve', '--data-dir', dataDir, '--port', String(port),
    '--stale-seconds', String(staleSeconds), ...(demo ? ['--demo'] : [])], {
    cwd: dataDir, windowsHide: true, env: isolatedEnv(dataDir),
  });
  const stopped = once(child, 'close');
  let error = '';
  child.stderr.on('data', chunk => { error += chunk; });
  await Promise.race([once(child.stdout, 'data'), stopped.then(() => { throw new Error(error || 'Server exited'); })]);
  return { port, pid: child.pid!, async close() {
    child.kill();
    await stopped;
    // Windows TerminateProcess cannot run a signal handler. Recover the
    // closed fixture and checkpoint it before a test copies the main file.
    if (process.platform === 'win32') {
      const db = new DatabaseSync(join(dataDir, 'sitrepd.sqlite'));
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } finally { db.close(); }
    }
  } };
}
