import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { readTask } from './mcp-fixture.js';
import { executable } from './backend.js';


// Run the built executable as an independent user with no model keys.
async function launch(t: TestContext, demo: false | 'zh' | 'en') {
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
  if (demo === 'en') args.push('--lang', 'en');
  const child = spawn(executable, [...args, '--port', port], {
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
    if (demo ? /^(已回放全部|Replayed all)/.test(line) : line.startsWith('数据目录')) break;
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
    command: executable,
    args: ['mcp', '--port', port, '--data-dir', dataDir],
  }));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['begin_task', 'get_handoff', 'get_task', 'report_event', 'report_update']);
  const [start] = (await readFile('demo/fusion.ndjson', 'utf8')).split(/\r?\n/);
  const ack = await client.callTool({ name: 'report_event', arguments: JSON.parse(start) });
  assert.equal(ack.isError, false);
  const state = await readTask(client, 'docs-move');
  assert.equal(state.version, 1);
  assert.equal(state.last_event.subtopic, '迁移准备');
  assert.deepEqual(errors, []);
});

async function checkDemo(t: TestContext, lang: 'zh' | 'en') {
  const { dataDir, output, url } = await launch(t, lang);
  if (process.platform !== 'win32') {
    assert.equal((await stat(dataDir)).mode & 0o777, 0o700);
    assert.equal((await stat(join(dataDir, 'write.token'))).mode & 0o777, 0o600);
  }
  const english = lang === 'en';
  assert.match(output.at(-1)!, english ? /Replayed all 24 demo reports/ : /已回放全部 24 条/);
  assert.ok(!output.some(line => line.startsWith('npm run replay')));
  const receipts = output.filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  assert.equal(receipts.length, 24);
  assert.deepEqual(receipts.filter(r => r.task_id === 'docs-move').map(r => r.seq), Array.from({ length: 15 }, (_, i) => i + 1));
  const index = await (await fetch(url + '/api/tasks')).json();
  assert.equal(index.demo, true);
  assert.equal(index.tasks.length, 4);
  for (const row of index.tasks) assert.equal(row.project, english ? 'Help Center Migration' : '帮助中心迁移');
  const experiment = index.tasks.find((r: { task_id: string }) => r.task_id === 'docs-suggest');
  assert.equal(experiment.status, 'cancelled');
  assert.equal(experiment.parent_task, 'docs-move');
  const ongoing = index.tasks.find((r: { task_id: string }) => r.task_id === 'docs-localize');
  assert.equal(ongoing.parent_task, 'docs-index');
  assert.equal(ongoing.status, 'running');
  assert.equal(ongoing.open_problems, 1);
  const state = await (await fetch(url + '/api/tasks/docs-move')).json();
  assert.equal(state.status, 'done');
  assert.equal(state.version, 15);
  assert.deepEqual([...new Set(state.events.map((e: { subtopic: string }) => e.subtopic))],
    english ? ['Preparation', 'Link repair', 'QA and release'] : ['迁移准备', '修复失效链接', '并行验收与发布']);
  assert.equal(state.last_event.event_id, 'e15');
  assert.match(state.last_event.evidence, /240\/240.*862.*518.*50\/50/);
  assert.equal(state.next, null);
  assert.equal(state.pending_ask, null);
  assert.deepEqual(state.open_problems, []);
}

test('默认中文演示包含四项任务和已取消的分支，主任务保留 3 阶段 15 节点', t => checkDemo(t, 'zh'));
test('英文演示通过 --lang en 回放四项任务和 24 个节点', t => checkDemo(t, 'en'));

test('两种演示的任务、分支、阶段边界和验收数字一致，英文样例不混入中文', async () => {
  async function fixture(name: string) {
    const content = await readFile('demo/' + name + '.ndjson', 'utf8');
    if (name === 'project-en') assert.doesNotMatch(content, /\p{Script=Han}/u);
    return content.trim().split(/\r?\n/).map(line => JSON.parse(line) as Record<string, unknown>);
  }
  function structure(events: Record<string, unknown>[]) {
    const stages: unknown[] = [], agents: unknown[] = [];
    return events.map(({ project, subtopic, subagent, text, detail, next, evidence, ...event }) => {
      assert.ok(detail && subtopic);
      if (!stages.includes(subtopic)) stages.push(subtopic);
      if (subagent && !agents.includes(subagent)) agents.push(subagent);
      const numbers = [text, detail, next, evidence].join(' ').match(/\d+(?:\/\d+)?/g)?.sort();
      return { ...event, stage: stages.indexOf(subtopic), agent: agents.indexOf(subagent), numbers };
    });
  }
  const zh = [...await fixture('fusion'), ...await fixture('project-zh')];
  assert.deepEqual(structure(await fixture('project-en')), structure(zh));
});

test('--lang 仅用于播种演示且只允许 zh 或 en', async t => {
  const { env, port } = await launch(t, false);
  for (const flags of [['--lang', 'zh'], ['--seed', '--lang', 'fr']]) {
    await assert.rejects(promisify(execFile)(executable, [
      'serve', '--temp', '--demo', '--port', port, ...flags,
    ], { env, windowsHide: true, timeout: 5000 }), { stderr: /--lang.*--seed.*zh.*en/ });
  }
});

test('sitrepd replay 可在第 14 条暂停并单独续播第 15 条', async t => {
  const { port, dataDir, env, url } = await launch(t, false);
  const state = async () => (await fetch(url + '/api/tasks/docs-move')).json();
  async function replay(...range: string[]) {
    const { stdout } = await promisify(execFile)(executable, [
      'replay', 'demo/fusion.ndjson', ...range, '--port', port, '--data-dir', dataDir,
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
