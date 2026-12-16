import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { readTask } from './mcp-fixture.js';

const bin = resolve(JSON.parse(await readFile('package.json', 'utf8')).bin.sitrepd);

// Run the built executable as an independent user with no model keys.
async function launch(t: TestContext, demo: boolean) {
  const dir = await mkdtemp(join(tmpdir(), 'sitrepd cli-'));
  const env = {
    HOME: dir, USERPROFILE: dir, TMPDIR: dir, TEMP: dir, TMP: dir,
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
  };
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  assert.ok(address && typeof address !== 'string');
  const port = String(address.port);
  await promisify(probe.close.bind(probe))();

  const args = demo ? ['serve', '--temp', '--demo', '--seed'] : ['--data-dir', dir];
  const child = spawn(process.execPath, [bin, ...args, '--port', port], {
    env, windowsHide: true, timeout: 20_000,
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
    if (line.startsWith(demo ? '已回放全部' : '数据目录')) break;
  }
  const dataDir = output.find(line => line.startsWith('数据目录'))?.slice('数据目录'.length).trim();
  assert.ok(dataDir);
  return { port, dataDir, env, output, url: 'http://127.0.0.1:' + port };
}

test('省略子命令启动服务，sitrepd mcp 只输出协议并支持真实 SDK 读写', async t => {
  const { port, dataDir, url } = await launch(t, false);
  assert.deepEqual((await (await fetch(url + '/api/tasks')).json()).tasks, []);
  const client = new Client({ name: 'cli-test', version: '1' });
  t.after(() => client.close());
  const errors: Error[] = [];
  client.onerror = error => errors.push(error);
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [bin, 'mcp', '--port', port, '--data-dir', dataDir],
  }));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['get_task', 'report_event']);
  const [start] = (await readFile('demo/fusion.ndjson', 'utf8')).split(/\r?\n/);
  const ack = await client.callTool({ name: 'report_event', arguments: JSON.parse(start) });
  assert.equal(ack.isError, false);
  const state = await readTask(client, 'docs-move');
  assert.equal(state.version, 1);
  assert.equal(state.last_event.subtopic, '迁移准备');
  assert.deepEqual(errors, []);
});

test('默认演示直接显示 3 个子主题，15 条简报全部送达并终验完成', async t => {
  const { output, url } = await launch(t, true);
  assert.match(output.at(-1)!, /已回放全部 15 条/);
  assert.ok(!output.some(line => line.startsWith('npm run replay')));
  const receipts = output.filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  assert.deepEqual(receipts.map(r => r.seq), Array.from({ length: 15 }, (_, i) => i + 1));
  assert.equal((await (await fetch(url + '/api/tasks')).json()).demo, true);
  const state = await (await fetch(url + '/api/tasks/docs-move')).json();
  assert.equal(state.status, 'done');
  assert.equal(state.version, 15);
  assert.deepEqual([...new Set(state.events.map((e: { subtopic: string }) => e.subtopic))],
    ['迁移准备', '修复失效链接', '并行验收与发布']);
  assert.equal(state.last_event.event_id, 'e15');
  assert.match(state.last_event.evidence, /240\/240.*862.*518.*50\/50/);
  assert.equal(state.next, null);
  assert.equal(state.pending_ask, null);
  assert.deepEqual(state.open_problems, []);
});

test('sitrepd replay 可在第 14 条暂停并单独续播第 15 条', async t => {
  const { port, dataDir, env, url } = await launch(t, false);
  const state = async () => (await fetch(url + '/api/tasks/docs-move')).json();
  async function replay(...range: string[]) {
    const { stdout } = await promisify(execFile)(process.execPath, [
      bin, 'replay', 'demo/fusion.ndjson', ...range, '--port', port, '--data-dir', dataDir,
    ], { env, windowsHide: true, timeout: 12_000 });
    return stdout.split(/\r?\n/).filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  }
  assert.equal((await replay('--to', '14')).length, 14);
  const before = await state();
  assert.equal(before.version, 14);
  assert.equal(before.status, 'running');
  assert.partialDeepStrictEqual(before.last_event, {
    event_id: 'e14', parent_id: 'e13', subagent: '搜索测试', outcome: 'dropped',
  });
  assert.deepEqual(await replay('--from', '15'), [
    { task_id: 'docs-move', event_id: 'e15', seq: 15, version: 15, duplicate: false },
  ]);
  const after = await state();
  assert.equal(after.status, 'done');
  assert.equal(after.version, 15);
  assert.deepEqual(after.events.slice(0, 14), before.events);
});
