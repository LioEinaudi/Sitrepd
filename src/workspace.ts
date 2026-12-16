import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { actorSchema, idSchema, projectSchema } from './protocol.js';

const pointerSchema = z.object({
  task_id: idSchema,
  port: z.number().int().min(1).max(65535),
  data_dir: z.string().refine(path => isAbsolute(path) && !path.includes('\0') &&
    (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path))),
  actor: actorSchema,
  subtopic: actorSchema.optional(),
  project: projectSchema.optional(),
}).strict();
export type Pointer = z.infer<typeof pointerSchema>;

// Do not follow a checkout's symlink to a different pointer or exclude file.
function entry(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info?.isSymbolicLink()) throw new Error(`不允许使用符号链接 ${path}`);
  return info;
}

function workspaceRoot(workspace: string) {
  const start = resolve(workspace);
  for (let root = start; ; root = dirname(root)) {
    const marker = entry(join(root, '.git'));
    if (marker) return { root, marker };
    if (root === dirname(root)) return { root: start, marker: undefined };
  }
}

// init and untrack can modify files even without a running service. Reject
// redirected directory components as well as links at the destination.
export function trackingRoot(workspace: string) {
  if (!workspace.trim()) throw new Error('--workspace 目录不能为空。');
  for (let dir = resolve(workspace); ; dir = dirname(dir)) {
    if (!entry(dir)?.isDirectory()) throw new Error('工作区目录不存在或无效 ' + dir);
    if (dir === dirname(dir)) break;
  }
  return workspaceRoot(workspace).root;
}

function gitMetadata(root: string, ...args: string[]) {
  // Drop repository overrides, but retain user configuration (including the
  // safe.directory entries provided by isolated development environments).
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_PREFIX']) delete env[key];
  return execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd: root, encoding: 'utf8', env, windowsHide: true, stdio: 'pipe',
  }).trimEnd();
}

// A tracked file or an explicit unignore takes priority over info/exclude.
// Do not trust a pointer shipped by a checkout, or replace such a file.
function checkPrivate({ root, marker }: ReturnType<typeof workspaceRoot>) {
  if (!marker || (marker.isDirectory() && !entry(join(root, '.git', 'HEAD')))) return;
  try {
    gitMetadata(root, 'check-ignore', '-q', '--', '.sitrepd/current.json');
  } catch {
    throw new Error('Git 未确认 .sitrepd/current.json 已忽略，请检查 Git 命令、已跟踪文件和忽略规则。');
  }
}

// A linked worktree's .git is a file. Let Git locate its shared info directory.
function excludePointer({ root, marker }: ReturnType<typeof workspaceRoot>) {
  if (!marker) return;
  const git = join(root, '.git');
  const common = marker.isDirectory() ? git : gitMetadata(root, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  const info = join(common, 'info');
  if (!entry(info)) mkdirSync(info, { recursive: true });
  const exclude = join(info, 'exclude');
  const existing = entry(exclude);
  if (existing && (!existing.isFile() || existing.nlink > 1)) throw new Error('Git info/exclude 必须是普通文件');
  const rules = existing ? readFileSync(exclude, 'utf8') : '';
  const rule = '/.sitrepd/';
  if (!rules.split(/\r?\n/).includes(rule)) {
    const newline = rules.includes('\r\n') ? '\r\n' : '\n';
    appendFileSync(exclude, (rules && !rules.endsWith('\n') ? newline : '') + rule + newline);
  }
}

export function readPointer(workspace: string): Pointer | undefined {
  const project = workspaceRoot(workspace);
  const dir = join(project.root, '.sitrepd');
  if (!entry(dir)) return;
  const file = join(dir, 'current.json');
  const info = entry(file);
  if (!info) return;
  checkPrivate(project);
  if (info.isFile() && info.size <= 64 * 1024) {
    const raw = readFileSync(file, 'utf8');
    try {
      return pointerSchema.parse(JSON.parse(raw));
    } catch {
      // Keep malformed JSON and any unexpected sensitive fields out of stderr.
    }
  }
  throw new Error('工作区 .sitrepd/current.json 无效，请用 sitrepd use <task_id> 重新绑定。');
}

function lockEntry(path: string) {
  const info = entry(path);
  if (info && (!info.isFile() || info.nlink !== 1 || info.size > 4096)) {
    throw new Error('工作区锁必须是普通小文件，不能是链接。');
  }
  return info;
}

function readLock(path: string) {
  const info = lockEntry(path);
  if (!info) return;
  try {
    return { info, raw: readFileSync(path, 'utf8') };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function staleLock({ info, raw }: NonNullable<ReturnType<typeof readLock>>) {
  if (Date.now() - info.mtimeMs > 15_000) return true;
  // New locks may still be empty. Legacy locks contained only a decimal PID.
  let pid: number;
  try {
    const data = JSON.parse(raw);
    pid = typeof data === 'number' ? data : data?.pid;
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

// Recheck the bytes and file identity after probing a stale PID. A different
// process may already have reclaimed the old lock and installed its own.
function unlock(path: string, owner: string, prior?: ReturnType<typeof lockEntry>) {
  const current = readLock(path);
  if (!current || current.raw !== owner) return;
  if (prior && (prior.dev !== current.info.dev || prior.ino !== current.info.ino ||
      prior.mtimeMs !== current.info.mtimeMs || prior.ctimeMs !== current.info.ctimeMs)) return;
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

// Serialize the read/check/rename with other CLI writers. No network access
// is allowed inside this critical section. Readers only see complete files.
function mutatePointer<T>(root: string, change: (file: string) => T): T {
  const file = join(root, '.sitrepd', 'current.json');
  const lock = file + '.lock';
  const owner = JSON.stringify({ pid: process.pid, created_at: Date.now(), nonce: randomUUID() });
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let retry = 0; ; retry++) {
    lockEntry(lock);
    try {
      writeFileSync(lock, owner, { flag: 'wx', mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || retry === 100) throw error;
      const held = readLock(lock);
      if (!held) continue;
      if (staleLock(held)) unlock(lock, held.raw, held.info);
      else Atomics.wait(wait, 0, 0, 10);
    }
  }
  try {
    return change(file);
  } finally {
    unlock(lock, owner);
  }
}

export function syncSubtopic(workspace: string, expected: Pointer, subtopic: string) {
  // Another process may have run use, start or untrack during the request.
  const { root } = workspaceRoot(workspace);
  if (!entry(join(root, '.sitrepd'))) return;
  mutatePointer(root, file => {
    const current = readPointer(root);
    if (!current || current.task_id !== expected.task_id || current.port !== expected.port ||
        relative(current.data_dir, expected.data_dir) || current.subtopic === subtopic) return;
    const data = pointerSchema.parse({ ...current, subtopic });
    replaceFile(file, JSON.stringify(data) + '\n', 0o600);
  });
}

export function removePointer(workspace: string, endpoint: { port?: number; dataDir?: string } = {}): boolean {
  const root = trackingRoot(workspace);
  // Refuse malformed, version-controlled or redirected bindings just as
  // resume would. The service and its data directory are never opened.
  if (!entry(join(root, '.sitrepd'))) return false;
  return mutatePointer(root, file => {
    const current = readPointer(root);
    if (!current) return false;
    if ((endpoint.port !== undefined && endpoint.port !== current.port) ||
        (endpoint.dataDir !== undefined && relative(endpoint.dataDir, current.data_dir))) {
      throw new Error('指定的服务与工作区绑定不匹配，未移除指针。');
    }
    unlinkSync(file);
    return true;
  });
}

export function writePointer(workspace: string, pointer: Pointer) {
  const data = pointerSchema.parse(pointer);
  const project = workspaceRoot(workspace);
  const dir = join(project.root, '.sitrepd');
  if (!entry(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  mutatePointer(project.root, file => {
    entry(file);
    excludePointer(project);
    checkPrivate(project);
    replaceFile(file, JSON.stringify(data) + '\n', 0o600);
  });
}

// Readers see either the old complete file or the new one.
export function replaceFile(file: string, content: string, mode: number) {
  const temporary = join(dirname(file), randomUUID() + '.tmp');
  writeFileSync(temporary, content, { mode, flag: 'wx' });
  try {
    renameSync(temporary, file);
  } catch (error) {
    unlinkSync(temporary);
    throw error;
  }
}
