import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function defaultConfig() {
  return { port: 4317, dataDir: join(homedir(), '.local', 'share', 'sitrepd') };
}

export function config() {
  const defaults = defaultConfig();
  const port = Number(process.env.SITREPD_PORT ?? defaults.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('无效端口');
  const dataDir = resolve(process.env.SITREPD_DATA_DIR || defaults.dataDir);
  return { port, dataDir };
}

export function readToken(dataDir: string): string {
  const token = readFileSync(join(dataDir, 'write.token'), 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(token)) throw new Error('写入凭据格式无效');
  return token;
}

export function initDataDir(dataDir: string) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(join(dataDir, 'write.token'), randomBytes(32).toString('hex'), {
      mode: 0o600, flag: 'wx',
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  return readToken(dataDir);
}
