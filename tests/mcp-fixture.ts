import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { StoredEvent, TaskState } from '../web/types.js';
import { executable, startService, type ServiceOptions } from './backend.js';

export async function mcpFixture(t: TestContext, count = 2, options: ServiceOptions = {}) {
  const dataDir = await realpath(await mkdtemp(join(tmpdir(), 'sitrepd-client-')));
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
    args: ['mcp'],
    env: { HOME: dataDir, USERPROFILE: dataDir, SITREPD_PORT: String(port), SITREPD_DATA_DIR: dataDir },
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

// Each caller has one writer per task. If a response is lost after commit,
// the transport can retry the same event and receive a duplicate receipt.
export function assertLatestReceipt(
  result: Awaited<ReturnType<Client['callTool']>>,
  { task_id, event_id, base_version }: { task_id: string; event_id: string; base_version: number },
) {
  assert.equal(result.isError, false);
  const ack = result.structuredContent;
  assert.ok(ack && typeof ack === 'object' && 'duplicate' in ack);
  const { duplicate, ...receipt } = ack;
  assert.equal(typeof duplicate, 'boolean');
  const seq = base_version + 1;
  assert.deepEqual(receipt, { task_id, event_id, seq, version: seq });
  return duplicate;
}

export async function readTask(client: Client, task_id: string, after_seq?: number) {
  const result = await client.callTool({ name: 'get_task', arguments: { task_id, after_seq } });
  assert.equal(result.isError, false);
  return result.structuredContent as TaskState & { events: StoredEvent[] };
}
