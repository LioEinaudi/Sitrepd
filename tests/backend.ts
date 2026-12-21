import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';
import type { Receipt, StoredEvent, TaskState, TaskSummary } from '../web/types.js';

// Workspace discovery walks up to the Git root. A fixture nested inside
// this checkout could otherwise resolve to a developer's real binding.
const checkout = realpathSync(resolve(import.meta.dirname, import.meta.filename.endsWith('.ts') ? '..' : '../..'));
const temp = relative(checkout, realpathSync(tmpdir()));
if (!isAbsolute(temp) && temp !== '..' && !temp.startsWith('..' + sep)) {
  throw new Error('Set TMPDIR, TMP and TEMP outside the Sitrepd checkout before running the tests.');
}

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
  read_auth: boolean;
  auth_v: number;
  privacy_policy: string;
}

export const scopes = ['read', 'report', 'admin'] as const;
export type Scope = typeof scopes[number];

export function readToken(dataDir: string, scope: Scope) {
  return readFileSync(join(dataDir, scope + '.token'), 'utf8').trim();
}

export function bearer(dataDir: string, scope: Scope) {
  return { authorization: 'Bearer ' + readToken(dataDir, scope) };
}

// Pre-existing legacy files need a private parent *before* the first launch.
export function privateTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'sitrepd-private-'));
  if (process.platform === 'win32') {
    const opts = { windowsHide: true, encoding: 'utf8' } as const;
    const user = execFileSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], opts).match(/S-1-[0-9-]+/)?.[0];
    if (!user) throw new Error('Missing fixture owner');
    execFileSync('icacls.exe', [dir, '/inheritance:r', '/grant:r', '*' + user + ':(OI)(CI)F'], opts);
  }
  return dir;
}

// Fault-injection relays stand in for the daemon. Its proof is bound to the
// relay's own port, and every subsequent Bearer must use that same socket.
const verified = new WeakMap<IncomingMessage['socket'], string>();
export function relayProof(req: IncomingMessage, res: ServerResponse, dir: string) {
  const url = new URL(req.url!, 'http://127.0.0.1');
  if (url.pathname !== '/api/auth/proof') {
    if (req.headers.authorization && verified.get(req.socket) !== req.headers.authorization) {
      throw new Error('Native client sent an unverified credential');
    }
    return false;
  }
  const scope = scopes.find(value => value === url.searchParams.get('scope'));
  const nonce = url.searchParams.get('nonce');
  if (!scope || !nonce || !/^[0-9a-f]{32}$/.test(nonce) || req.headers.authorization) {
    throw new Error('Invalid client proof challenge');
  }
  const token = readToken(dir, scope);
  const proof = createHmac('sha256', token).update(`sitrepd-v2-proof:${scope}:${nonce}:${req.socket.localPort}`).digest('hex');
  verified.set(req.socket, 'Bearer ' + token);
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ proof }));
  return true;
}

export function forward(req: IncomingMessage, backend: TestClient, body?: string) {
  return fetch(backend.url.slice(0, -1) + req.url, {
    method: req.method, body, redirect: 'error',
    headers: { ...(req.headers.authorization && { authorization: req.headers.authorization }),
      ...(body && { 'content-type': 'application/json' }) },
  });
}

function base(port: number) {
  if (!port || port === 4317) throw new Error('Expected an isolated test port');
  return 'http://127.0.0.1:' + port + '/';
}

export async function getHealth({ port, dataDir }: Endpoint): Promise<Health | null> {
  try {
    const response = await fetch(base(port) + 'api/health/full', {
      signal: AbortSignal.timeout(5000), redirect: 'error',
      headers: { connection: 'close', ...(existsSync(join(dataDir, 'read.token')) && bearer(dataDir, 'read')) },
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
      headers: event ? { ...bearer(this.endpoint.dataDir, 'report'), 'content-type': 'application/json' }
        : bearer(this.endpoint.dataDir, 'read'),
      ...(event && { method: 'POST', body: JSON.stringify(event) }),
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
  if (!address || typeof address === 'string' || address.port === 4317) throw new Error('Missing isolated port');
  return address.port;
}

// Run the built executable as an independent user with no model keys.
export async function launch(t: TestContext, demo: false | 'zh' | 'en' | 'unseeded') {
  const dir = await mkdtemp(join(tmpdir(), 'sitrepd cli-'));
  const env = isolatedEnv(dir);
  const port = String(await freePort());

  const args = demo ? ['serve', '--temp', '--demo'] : ['--data-dir', dir];
  const seeded = demo && demo !== 'unseeded';
  if (seeded) args.push('--seed');
  if (demo === 'en') args.push('--lang', 'en');
  const child = spawn(executable, [...args, '--port', port], {
    env, windowsHide: true, timeout: 120_000,
  });
  const stopped = once(child, 'close');
  t.after(async () => {
    child.kill();
    await stopped;
    await rm(dir, { recursive: true, force: true });
  });
  const lines = createInterface({ input: child.stdout });
  const output: string[] = [];
  for await (const line of lines) {
    output.push(line);
    if (seeded ? /^(已回放全部|Replayed all)/.test(line) : line.startsWith('数据目录')) break;
  }
  const dataDir = output.find(line => line.startsWith('数据目录'))?.slice('数据目录'.length).trim();
  if (!dataDir) throw new Error('Server exited before reporting its data directory');
  return { port, dataDir, env, output, url: 'http://127.0.0.1:' + port };
}

export type ServiceOptions = { demo?: boolean; staleSeconds?: number; privacy?: 'minimal' | 'standard' | 'strict' };
export async function startService(options: { dataDir: string; port?: number } & ServiceOptions) {
  const { dataDir, demo, privacy, staleSeconds = 1800 } = options;
  const port = options.port || await freePort();
  base(port);
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const child = spawn(executable, ['serve', '--data-dir', dataDir, '--port', String(port),
    '--stale-seconds', String(staleSeconds), ...(demo ? ['--demo'] : []), ...(privacy ? ['--privacy', privacy] : [])], {
    cwd: dataDir, windowsHide: true, env: isolatedEnv(dataDir),
  });
  const stopped = once(child, 'close');
  let error = '';
  child.stderr.on('data', chunk => { error += chunk; });
  await Promise.race([once(child.stdout, 'data'), stopped.then(() => { throw new Error(error || 'Server exited'); })]);
  return { port, pid: child.pid!, stderr: () => error, async close() {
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
