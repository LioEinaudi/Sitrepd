import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { SitrepClient } from '../src/client.js';
import { parseEvent } from '../src/protocol.js';
import { startService } from '../src/server.js';

const bin = resolve('dist/src/cli.js');
const run = promisify(execFile);

async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'sitrepd cli-'));
  const dir = join(root, 'project');
  const sub = join(dir, 'nested');
  const dataDir = join(root, 'service');
  await mkdir(sub, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root,
    SSH_CONNECTION: 'test' };
  await run('git', ['init', '-q'], { cwd: dir, env, windowsHide: true });
  const cli = async (...args: string[]) => {
    const { stdout, stderr } = await run(process.execPath, [bin, ...args],
      { cwd: sub, env, windowsHide: true, timeout: 15000 });
    assert.equal(stderr, '');
    return stdout.trim();
  };
  const pointer = async () => JSON.parse(await readFile(join(dir, '.sitrepd', 'current.json'), 'utf8'));
  return { cli, dir, dataDir, pointer };
}

test('resume selects an explicit ID, a binding or one active task and otherwise lists choices', async t => {
  const { cli, dir, dataDir, pointer } = await workspace(t);
  const service = await startService({ dataDir, port: 0 });
  try {
    const { port } = service;
    const client = new SitrepClient({ dataDir, port });
    const endpoint = ['--port', String(port), '--data-dir', dataDir];
    const report = (fields: object) => client.report(parseEvent({
      v: 1, task_id: 'first', type: 'start', text: '发布文档', actor: 'writer',
      event_id: 'start', base_version: 0, next: '检查目录', subtopic: '准备', ...fields,
    }));
    assert.deepEqual(JSON.parse(await cli('resume', ...endpoint, '--json')), { tasks: [] });
    await report({});
    await report({ type: 'ask', event_id: 'ask1', base_version: 1, text: '发布时间？' });
    const first = JSON.parse(await cli('brief', '--json', ...endpoint));
    assert.equal(first.pending_ask.event_id, 'ask1');
    assert.equal(first.base_version, 2);
    assert.equal(first.url, client.dashboard('first'));
    await report({ task_id: 'second' });
    const choices = JSON.parse(await cli('resume', '--json', ...endpoint));
    assert.deepEqual(choices.tasks.map((t: { task_id: string }) => t.task_id).sort(), ['first', 'second']);
    assert.match(await cli('resume', ...endpoint), /指定任务/);
    await cli('use', 'first', ...endpoint, '--actor', 'reviewer');
    assert.deepEqual(await pointer(), { task_id: 'first', actor: 'reviewer', port, data_dir: dataDir, subtopic: '准备' });
    assert.match(await cli('resume'), /--ref ask1/);
    assert.equal(JSON.parse(await cli('resume', 'second', '--json')).task_id, 'second');
    assert.match(await cli('status'), /工作区任务 first · waiting/);
    await cli('use', 'second', '--workspace', dir);
    assert.equal(JSON.parse(await cli('resume', '--json')).task_id, 'second');
    await assert.rejects(cli('use', 'missing'), /未找到此任务/);
    assert.equal((await pointer()).task_id, 'second');
    const rules = await readFile(join(dir, '.git/info/exclude'), 'utf8');
    assert.equal(rules.split(/\r?\n/).filter(s => s === '/.sitrepd/').length, 1);
  } finally {
    await service.close();
  }
});
