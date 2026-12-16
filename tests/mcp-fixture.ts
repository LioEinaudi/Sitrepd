import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { StoredEvent, TaskState } from '../src/protocol.js';
import { executable, mcpArgs, startService } from './backend.js';

export async function mcpFixture(t: TestContext, count = 2, options: { staleSeconds?: number; demo?: boolean } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'sitrepd-client-'));
  let service = await startService({ dataDir, port: 0, ...options });
  const { port } = service;
  const clients = Array.from({ length: count }, (_, i) => new Client({ name: 'test-' + i, version: '1' }));
  t.after(async () => {
    await Promise.all(clients.map((client) => client.close()));
    await service.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  await Promise.all(clients.map((client) => client.connect(new StdioClientTransport({
    command: executable,
    args: mcpArgs(fileURLToPath(new URL('../src/mcp.js', import.meta.url))),
    env: { SITREPD_PORT: String(port), SITREPD_DATA_DIR: dataDir },
  }))));

  async function restart(whileStopped: () => Promise<void>) {
    await service.close();
    try {
      await whileStopped();
    } finally {
      service = await startService({ dataDir, port, ...options });
    }
  }
  return { port, pid: service.pid, clients, restart, dataDir };
}

export async function readTask(client: Client, task_id: string, after_seq?: number) {
  const result = await client.callTool({ name: 'get_task', arguments: { task_id, after_seq } });
  assert.equal(result.isError, false);
  return result.structuredContent as TaskState & { events: StoredEvent[] };
}
