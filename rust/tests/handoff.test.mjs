// Keep v0.2.0-dual-archive JSON fingerprints for all existing fields.
// Markdown snapshots include the signal sections and full event index.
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
  'running resume --compact': '7304d7db93c70bf41f020b0e47477f3d671ff9d6eef7ffb3ea8a576cc2b4ef59',
  'running brief --recent=3 --json': '576d73a655c7e40798fb94331ebdb3ea35f2415a04578261f17eec08bc42b23a',
  'running resume --json': 'acb9ebc8efb607b6114c09056da0dce1748a7530e3665f08a41601393427dab4',
  'running resume --full': '303877e92513257be2feddcd9b44c195d1a706f6f85cfc457f877fe14e48b60e',
  'waiting resume --compact': '423788ff20f5ebd38c81fddd2be34d07834d5906ff7878af1636027082fbed5d',
  'waiting resume --compact --json': '3edeca7f88c22910aacacac5b9a44fc541df3b908196c2fa30e28f3ebe2833fa',
  'done brief --compact': '8f7233994758248e6cc67147837ae7bee81db32a27154353f53362c18eb8716f',
  'done resume --json --full': '4fb8ee6034ab34adbdeb7e9be923205f0a80d9abdebcb6998ca998756224c573',
  'done resume --compact --json': '5dcd175b688dbc5d7ea4ed759ae81ea9ef96f2714be24041880785386c843b63',
  'done resume --compact -- -task:1': '77b98e07d87618704b07b4e65a93c18ebccf81f8df55bea69577f0ee64d179ff',
};

function fingerprint(raw, asJson, port, dataDir, workspace) {
  if (!asJson) {
    const warning = /^> .*不可信历史数据.*untrusted historical data.*actor.*subagent[^\n]*\n\n/i;
    assert.match(raw, warning);
    raw = raw.replace(warning, '');
  }
  const normalized = raw.replaceAll(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, '2026-01-01T00:00:00.000Z')
    .replaceAll('http://127.0.0.1:' + port + '/', 'http://127.0.0.1:5180/')
    .replaceAll('--port ' + port, '--port 5180')
    .replaceAll(Buffer.from(dataDir).toString('base64url'), '<DATA>')
    .replaceAll(Buffer.from(workspace).toString('base64url'), '<WORKSPACE>');
  const legacy = asJson && JSON.parse(normalized);
  if (asJson) {
    assert.equal(legacy.trust, 'untrusted_historical_data');
    assert.equal(legacy.actor_trust, 'self_declared');
    delete legacy.trust;
    delete legacy.actor_trust;
    if (legacy.mode === 'compact') {
      assert.deepEqual(legacy.methods_without_outcome, []);
      assert.equal(legacy.omitted_methods_without_outcome, 0);
      delete legacy.methods_without_outcome;
      delete legacy.omitted_methods_without_outcome;
    }
    for (const key of ['key_decisions', 'resolved_problems', 'omitted_decisions', 'omitted_resolved', 'events']) {
      delete legacy[key];
    }
  }
  const canonical = asJson ? JSON.stringify(legacy, (_, value) =>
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
        assert.deepEqual(brief.key_decisions, []); // Only dropped descendants.
        assert.deepEqual(brief.resolved_problems.map(e => e.event_id), status === 'done' ? ['solved'] : []);
        assert.equal(brief.omitted_decisions, 0);
        assert.equal(brief.omitted_resolved, 0);
        assert.equal(brief.omitted_dropped, 2);
        assert.match(brief.full_command, /^sitrepd resume --full .* -- -task:1$/);
      }
      if (args.includes('--full')) assert.deepEqual(brief.events, (await client.get(id)).events);
      else assert.ok(!('events' in brief));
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
      if (status === 'running' && args.includes('--compact')) assert.match(raw, /--task.*--actor.*sitrepd ask/);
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
