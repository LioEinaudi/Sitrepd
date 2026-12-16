// Both read-only clients see exactly the same timestamps and base versions.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { SitrepClient } from '../../dist/src/client.js';
import { startService } from '../../dist/src/server.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const ts = [process.execPath, join(root, 'dist/src/cli.js')];
const rust = [resolve(process.env.SITREPD_TEST_RUST ||
  join(root, 'rust/target/release/sitrepd-rust' + (process.platform === 'win32' ? '.exe' : '')))];
const run = promisify(execFile);

test('both CLIs produce equivalent JSON and Markdown for a live, waiting and ended task', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sitrepd-handoff-'));
  const dataDir = join(dir, 'data %TEMP%');
  const workspace = join(dir, '工作区 $(command)');
  await mkdir(workspace);
  const service = await startService({ port: 0, dataDir });
  t.after(async () => {
    await service.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const client = new SitrepClient({ dataDir, port: service.port });
  const id = '-task:1';
  const cli = async ([program, ...prefix], args) => {
    const { stdout, stderr } = await run(program, [...prefix, ...args], {
      cwd: workspace, windowsHide: true, timeout: 15_000,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
        HOME: dir, USERPROFILE: dir, TEMP: dir, TMP: dir, TMPDIR: dir,
        SITREPD_PORT: String(service.port), SITREPD_DATA_DIR: dataDir },
    });
    assert.equal(stderr, '');
    return stdout;
  };

  let version = 0;
  async function add(type, event_id, fields = {}) {
    const ack = await client.report({
      v: 1, task_id: id, actor: 'lead', base_version: version, event_id, type, text: event_id,
      ...(type !== 'finish' && { next: '继续' }), ...fields,
    });
    assert.equal(ack.seq, ++version);
  }
  await add('start', 'open', { project: '报告 "$(sample)"', subtopic: '准备' });
  await cli(ts, ['use', '--', id]);
  const pointer = join(workspace, '.sitrepd/current.json');
  const original = await readFile(pointer);
  async function compare(...args) {
    const expected = await cli(ts, args);
    const actual = await cli(rust, args);
    // Only the executable name inside a generated command is backend-specific.
    const normalized = actual.replaceAll(/sitrepd-rust (?=start|progress|answer|resume|untrack)/g, 'sitrepd ');
    if (args.includes('--json')) assert.deepEqual(JSON.parse(normalized), JSON.parse(expected));
    else assert.equal(normalized, expected);
    assert.deepEqual(await readFile(pointer), original);
    assert.equal((await client.get(id, Number.MAX_SAFE_INTEGER)).version, version);
  }

  await add('decision', 'parent', { files: ['plan.md'] });
  for (let i = 0; i < 10; i++) {
    await add('progress', 'dropped-' + i, { parent_id: 'parent', outcome: 'dropped',
      detail: '📚'.repeat(200), files: ['sample.txt', 'plan.md'] });
  }
  await add('problem', 'issue', { detail: '🚧'.repeat(350) });
  for (let i = 0; i < 20; i++) {
    await add('progress', 'batch-' + i, { subtopic: i % 2 ? '测试' : '准备',
      detail: '📚'.repeat(240) + '!', text: '检查\n[链接](test)\x1b[0m' });
  }
  for (const name of ['__proto__', '9', '2']) {
    await add('progress', 'worker-' + name, { actor: 'qa', subagent: name, detail: '🔎'.repeat(350) });
  }
  await compare('resume', '--compact');
  await compare('brief', '--recent=3', '--json');
  await compare('resume', '--json');
  await compare('resume', '--full');

  await add('ask', '-confirm', { detail: '答'.repeat(310) });
  await compare('resume', '--compact');
  await compare('resume', '--compact', '--json');
  await add('answer', 'confirmed', { ref: '-confirm' });
  await add('resolve', 'solved', { ref: 'issue', evidence: '全部通过', subagent: '__proto__' });
  await add('finish', 'done', { result: 'done', evidence: '验收完成' });
  await compare('brief', '--compact');
  await compare('resume', '--json', '--full');
  await compare('resume', '--compact', '--json');
  await compare('resume', '--compact', '--', id);
});
