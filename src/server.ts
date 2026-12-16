import { randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { initDataDir } from './config.js';
import { AppError, idSchema, MAX_BYTES, type TaskSummary } from './protocol.js';
import { Store } from './store.js';
import { build, version } from './version.js';

type Options = { dataDir: string; port: number; staleSeconds?: number; demo?: boolean; onShutdown?: () => void };

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function guard(req: IncomingMessage, port: number, credential: Buffer) {
  const { host, origin } = req.headers;
  const suffix = port === 80 ? '' : ':' + port;
  if (!host || !['127.0.0.1' + suffix, 'localhost' + suffix].includes(host) ||
      req.headersDistinct.host?.length !== 1) {
    throw new AppError(403, 'BAD_HOST', '仅允许本机访问');
  }
  const site = req.headers['sec-fetch-site'];
  if ((origin !== undefined && origin !== 'http://' + host) ||
      (site && site !== 'same-origin' && site !== 'none')) {
    throw new AppError(403, 'BAD_ORIGIN', '不允许跨站访问');
  }
  if (req.method === 'POST') {
    if (origin !== undefined || site) throw new AppError(403, 'READ_ONLY', '浏览器只读');
    const provided = Buffer.from(req.headers.authorization ?? '');
    if (provided.length !== credential.length || !timingSafeEqual(provided, credential)) {
      throw new AppError(401, 'UNAUTHORIZED', '需要有效的写入凭据');
    }
  }
}

async function eventBody(req: IncomingMessage): Promise<unknown> {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new AppError(415, 'CONTENT_TYPE', '仅接受 application/json');
  }
  const tooLarge = new AppError(413, 'PAYLOAD_TOO_LARGE', '单条简报不能超过 16 KiB');
  if (Number(req.headers['content-length']) > MAX_BYTES) throw tooLarge;
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BYTES) throw tooLarge;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new AppError(400, 'INVALID_JSON', '请提交 UTF-8 JSON');
  }
}

const assets = new Map([
  ['/', 'text/html'],
  ['/style.css', 'text/css'],
  ['/project.css', 'text/css'],
  ['/manifest.webmanifest', 'application/manifest+json'],
  ['/icon.svg', 'image/svg+xml'],
]);

async function asset(path: string, res: ServerResponse) {
  let file: URL;
  let type = assets.get(path);
  if (type) {
    file = new URL('../../web' + (path === '/' ? '/index.html' : path), import.meta.url);
  } else if (/^\/[a-z0-9-]+\.js$/.test(path)) {
    file = new URL('../web' + path, import.meta.url);
    type = 'text/javascript';
  } else {
    throw new AppError(404, 'NOT_FOUND', '未找到资源');
  }
  const data = await readFile(file).catch(() => { throw new AppError(404, 'NOT_FOUND', '未找到资源'); });
  res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
  res.end(data);
}

export async function startService({ dataDir, port, staleSeconds = 1800, demo = false, onShutdown }: Options) {
  // A new server can point at a restored backup. Do not splice its tail into a cached history.
  const instance = randomUUID();
  const started_at = new Date().toISOString();
  let token: string;
  let credential: Buffer;
  let store: Store;
  const server = createServer({ requestTimeout: 10000, headersTimeout: 10000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
      guard(req, port, credential);
      const raw = req.url ?? '';
      if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) {
        throw new AppError(400, 'INVALID_PATH', '请求路径无效');
      }
      const { pathname, searchParams } = new URL(raw, 'http://127.0.0.1');
      if (req.method === 'POST' && raw === '/api/events') {
        const body = await eventBody(req);
        const containsToken = (v: unknown) => typeof v === 'string' && v.includes(token);
        if (body && typeof body === 'object' && Object.values(body).some(
          v => Array.isArray(v) ? v.some(containsToken) : containsToken(v),
        )) {
          throw new AppError(400, 'INVALID_EVENT', '请勿在简报中包含写入凭据');
        }
        return json(res, 200, store.report(body));
      }
      // Only a managed daemon accepts shutdown. A new service could have
      // reused the same port and token between the health check and this POST.
      if (req.method === 'POST' && raw === '/api/shutdown' && onShutdown) {
        if (req.headers['x-sitrepd-instance'] !== instance) {
          throw new AppError(409, 'INSTANCE_CHANGED', '服务实例已变更，请重新核对状态');
        }
        res.setHeader('Connection', 'close');
        res.once('finish', onShutdown);
        return json(res, 200, { ok: true, instance });
      }
      if (req.method !== 'GET') throw new AppError(405, 'METHOD_NOT_ALLOWED', '请求方法无效');
      if (raw === '/api/health') {
        return json(res, 200, { ok: true, pid: process.pid, port, data_dir: dataDir, instance, started_at, version, build });
      }
      if (raw === '/api/tasks') {
        const tasks = store.list().map((task): TaskSummary => {
          const { task_id, goal, actor, version, status, updated_at, started_at,
            project, parent_task, next, stage_count, problem_counts, last_event } = task;
          const proof = status === 'done' && last_event.type === 'finish' ? last_event.evidence : undefined;
          const chars = Array.from(proof ?? '');
          return {
            task_id, goal, actor, version, status, updated_at, started_at, project, parent_task, next, stage_count,
            open_problems: problem_counts.open, closed_problems: problem_counts.closed,
            evidence: chars.length > 120 ? chars.slice(0, 119).join('') + '…' : proof,
          };
        });
        return json(res, 200, { tasks, stale_seconds: staleSeconds, server_time: Date.now(), demo, instance });
      }
      const match = /^\/api\/tasks\/([^/]+)$/.exec(pathname);
      if (match) {
        let id: string;
        try { id = decodeURIComponent(match[1]); } catch { id = ''; }
        const cursor = searchParams.get('after_seq') ?? '0';
        if (!idSchema.safeParse(id).success || !/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor)) ||
            searchParams.size > 1 || (searchParams.size && !searchParams.has('after_seq'))) {
          throw new AppError(400, 'INVALID_QUERY', '无效的 task_id 或 after_seq');
        }
        return json(res, 200, store.get(id, Number(cursor)));
      }
      await asset(pathname, res);
    } catch (error) {
      if (!req.complete) {
        res.setHeader('Connection', 'close');
        req.resume();
      }
      const { status, code, message, version } = error instanceof AppError
        ? error : new AppError(500, 'INTERNAL_ERROR', '服务处理失败，请稍后重试');
      json(res, status, { error: { code, message, version } });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      const address = server.address();
      if (address && typeof address !== 'string') port = address.port;
      resolve();
    });
  });
  // Only the port owner touches the token and database. Initialize both
  // synchronously before the event loop can accept the first HTTP request.
  try {
    token = initDataDir(dataDir);
    credential = Buffer.from('Bearer ' + token);
    store = new Store(join(dataDir, 'sitrepd.sqlite'), { exclusive: true });
  } catch (error) {
    server.close();
    throw error;
  }
  return {
    port,
    started_at,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => {
        store.close();
        if (error) reject(error);
        else resolve();
      });
    }),
  };
}
