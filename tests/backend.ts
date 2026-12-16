// Tests run against the reference by default. The Rust path always launches
// the real binary in the test's own directory, including CLI and MCP calls.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startService as startNode } from '../src/server.js';

const rust = process.env.SITREPD_TEST_RUST;
export const executable = rust ? resolve(rust) : process.execPath;
export const cliName = rust ? 'sitrepd-rust' : 'sitrepd';
export const prefix = (entry: string) => rust ? [] : [entry];
export const mcpArgs = (entry: string) => rust ? ['mcp'] : [entry];

async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  await new Promise<void>(resolve => probe.close(() => resolve()));
  if (!address || typeof address === 'string') throw new Error('Missing port');
  return address.port;
}

export async function startService(options: Parameters<typeof startNode>[0]) {
  if (!rust) return { ...await startNode(options), pid: process.pid };
  const { dataDir, demo, staleSeconds = 1800 } = options;
  const port = options.port || await freePort();
  await mkdir(dataDir, { recursive: true });
  const child = spawn(executable, ['serve', '--data-dir', dataDir, '--port', String(port),
    '--stale-seconds', String(staleSeconds), ...(demo ? ['--demo'] : [])], {
    cwd: dataDir, windowsHide: true, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      HOME: dataDir, USERPROFILE: dataDir, TEMP: dataDir, TMP: dataDir, TMPDIR: dataDir },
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
