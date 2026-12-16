import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { config } from './config.js';
import { registerDaemon } from './daemon.js';
import { startService } from './server.js';

async function run(args: string[]) {
  const defaults = config();
  const { values } = parseArgs({ args, options: {
    port: { type: 'string' },
    'data-dir': { type: 'string' },
    'stale-seconds': { type: 'string' },
    daemon: { type: 'boolean' },
    temp: { type: 'boolean' },
    demo: { type: 'boolean' },
    seed: { type: 'boolean' },
  } });
  const port = Number(values.port ?? defaults.port);
  const staleSeconds = Number(values['stale-seconds'] ?? 1800);
  if (!Number.isInteger(port) || port < 1 || port > 65535 ||
      !Number.isSafeInteger(staleSeconds) || staleSeconds < 1 ||
      (values.temp && values['data-dir'] !== undefined) || values['data-dir'] === '' ||
      (values.daemon && (values.temp || values.demo)) ||
      (values.seed && !(values.temp && values.demo))) {
    throw new Error('参数无效');
  }
  const dataDir = values.temp ? mkdtempSync(join(tmpdir(), 'sitrepd-'))
    : resolve(values['data-dir'] ?? defaults.dataDir);
  const service = await startService({
    port, dataDir, staleSeconds, demo: values.demo, onShutdown: values.daemon ? shutdown : undefined,
  });
  if (values.daemon) {
    try {
      registerDaemon({ port, dataDir }, service.started_at);
    } catch (error) {
      await service.close();
      throw error;
    }
  }
  console.log(`Agent 简报  http://127.0.0.1:${service.port}/\n数据目录  ${dataDir}`);
  let stopping = false;
  function shutdown() {
    if (stopping) return;
    stopping = true;
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
    void service.close();
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  if (values.seed) {
    try {
      const sample = fileURLToPath(new URL('../../demo/fusion.ndjson', import.meta.url));
      const { replay } = await import('./replay.js');
      await replay([sample, '--port', String(port), '--data-dir', dataDir]);
      console.log('已回放全部 15 条模拟简报。点击第 3 和第 8 个节点，对比排障方案与并行子任务的采纳结果。');
    } catch (error) {
      console.error((error as Error).message);
      shutdown();
      process.exitCode = 1;
    }
  }
}

export async function serve(args: string[]) {
  try {
    await run(args);
  } catch (err) {
    console.error((err as NodeJS.ErrnoException).code === 'EADDRINUSE' ? '端口已占用，请改用 --port 指定端口' :
      (err as { errcode?: number }).errcode === 5 ? '数据目录已被其他服务占用，请复用已有服务或指定其他 --data-dir。' :
      '启动失败，请检查端口、数据目录、数据库版本及参数。--temp 与 --data-dir 互斥。');
    process.exitCode = 1;
  }
}

if (import.meta.main) await serve(process.argv.slice(2));
