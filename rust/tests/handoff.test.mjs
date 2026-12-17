// Canonical outputs captured from the v0.2.0-dual-archive reference.
// Cover all fields and Markdown formatting, including special keys, emoji
// truncation and command quoting. Only paths, times and ports vary per run.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { executable, startService, TestClient } from '../../dist/tests/backend.js';

const run = promisify(execFile);
const expected = {
  'running resume --compact': '28847e852c1575c13e7713baea2f1d966aaa5dcdb34c94d2655d2fd6beb750d7',
  'running brief --recent=3 --json': '576d73a655c7e40798fb94331ebdb3ea35f2415a04578261f17eec08bc42b23a',
  'running resume --json': 'acb9ebc8efb607b6114c09056da0dce1748a7530e3665f08a41601393427dab4',
  'running resume --full': '38cb38d5d30817a4ec055c5b42434d1e65ca94b19e564616ddf44de553ee7901',
  'waiting resume --compact': 'b3ab56bf905191d8d318797dc6b4987d5bb2246920bc9bf39e0df36b9f66882b',
  'waiting resume --compact --json': '3edeca7f88c22910aacacac5b9a44fc541df3b908196c2fa30e28f3ebe2833fa',
  'done brief --compact': 'b009400439c7a97144348db5c1ee3780f310cbc600f20c41924652778b5c31fc',
  'done resume --json --full': '4fb8ee6034ab34adbdeb7e9be923205f0a80d9abdebcb6998ca998756224c573',
  'done resume --compact --json': '5dcd175b688dbc5d7ea4ed759ae81ea9ef96f2714be24041880785386c843b63',
  'done resume --compact -- -task:1': 'f4bea11807b92d711215f4faa38d5198ff196c1a12f4de09b681191ec716e19e',
};

function fingerprint(raw, asJson, port, dataDir, workspace) {
  const normalized = raw.replaceAll(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, '2026-01-01T00:00:00.000Z')
    .replaceAll('http://127.0.0.1:' + port + '/', 'http://127.0.0.1:5180/')
    .replaceAll('--port ' + port, '--port 5180')
    .replaceAll(Buffer.from(dataDir).toString('base64url'), '<DATA>')
    .replaceAll(Buffer.from(workspace).toString('base64url'), '<WORKSPACE>');
  const canonical = asJson ? JSON.stringify(JSON.parse(normalized), (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value) : normalized;
  return createHash('sha256').update(canonical).digest('hex');
}

test('resume and brief preserve JSON and Markdown contracts for live, waiting and ended tasks', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'sitrepd-handoff-')));
  const dataDir = join(dir, 'data %TEMP%');
  const workspace = join(dir, '工作区 $(command)');
  await mkdir(workspace);
  const service = await startService({ port: 0, dataDir });
  t.after(async () => {
    await service.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const client = new TestClient({ dataDir, port: service.port });
  const id = '-task:1';
  const cli = async args => {
    const { stdout, stderr } = await run(executable, args, {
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
  await cli(['use', '--', id]);
  const pointer = join(workspace, '.sitrepd/current.json');
  const original = await readFile(pointer);
  async function compare(status, ...args) {
    const raw = await cli(args);
    const asJson = args.includes('--json');
    const state = await client.get(id, Number.MAX_SAFE_INTEGER);
    assert.deepEqual(await readFile(pointer), original);
    assert.equal(state.version, version);
    assert.equal(state.status, status);
    if (asJson) {
      const brief = JSON.parse(raw);
      assert.equal(brief.url, 'http://127.0.0.1:' + service.port + '/?task=-task%3A1');
      assert.equal(brief.updated_at, state.updated_at);
      assert.equal(brief.base_version, version);
      assert.deepEqual(brief.active_subagents.map(s => s.subagent),
        status === 'done' ? ['2', '9'] : ['2', '9', '__proto__']);
      assert.equal(brief.recent.length, args.includes('--recent=3') ? 3 : 5);
      if (brief.mode === 'compact') {
        assert.equal(brief.omitted_dropped, 2);
        assert.match(brief.full_command, /^sitrepd resume --full .* -- -task:1$/);
      }
      if (status === 'done') {
        assert.equal(brief.handoff_command, null);
        assert.match(brief.follow_up_hint.command, /^sitrepd start .* --parent-task="-task:1" /);
        assert.match(brief.follow_up_hint.untrack_command, /^sitrepd untrack --port /);
      } else if (status === 'waiting') {
        assert.match(brief.handoff_command, /^sitrepd answer --ref="-confirm" --task=-task:1 --prompt /);
      } else {
        assert.match(brief.handoff_command, /^sitrepd progress .*--task=-task:1 /);
      }
    } else {
      assert.ok(raw.includes(state.updated_at));
      assert.doesNotMatch(raw, /\x1b|\[链接\]\(test\)/);
      if (args.includes('--')) assert.doesNotMatch(raw, /sitrepd start|sitrepd untrack/);
    }
    const key = [status, ...args].join(' ');
    assert.equal(fingerprint(raw, asJson, service.port, dataDir, workspace), expected[key], key);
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
  await compare('running', 'resume', '--compact');
  await compare('running', 'brief', '--recent=3', '--json');
  await compare('running', 'resume', '--json');
  await compare('running', 'resume', '--full');

  await add('ask', '-confirm', { detail: '答'.repeat(310) });
  await compare('waiting', 'resume', '--compact');
  await compare('waiting', 'resume', '--compact', '--json');
  await add('answer', 'confirmed', { ref: '-confirm' });
  await add('resolve', 'solved', { ref: 'issue', evidence: '全部通过', subagent: '__proto__' });
  await add('finish', 'done', { result: 'done', evidence: '验收完成' });
  await compare('done', 'brief', '--compact');
  await compare('done', 'resume', '--json', '--full');
  await compare('done', 'resume', '--compact', '--json');
  await compare('done', 'resume', '--compact', '--', id);
});
