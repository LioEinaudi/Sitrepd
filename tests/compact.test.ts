import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import type { ReportEvent } from '../web/types.js';
import { cliName, executable, startService, TestClient } from './backend.js';
import { mcpFixture, readTask } from './mcp-fixture.js';
import { noiseEvents } from './noise.js';

const run = promisify(execFile);
const goal = '迁移帮助中心并验证旧链接';
const next = '按批次核对发布清单';

test('CLI and protocol guides give the same recent priorities in both languages', async () => {
  for (const folder of ['docs', 'docs/zh']) {
    const cli = await readFile(join(folder, 'cli.md'), 'utf8');
    const protocol = await readFile(join(folder, 'protocol.md'), 'utf8');
    const selection = protocol.split(/\r?\n/).find(line => line.startsWith('1. ') &&
      line.includes('`recent`') && line.includes('`detail`') && line.includes('`files`'));
    assert.ok(selection && cli.split(/\r?\n/).some(line =>
      line.includes('`--compact --json`') && line.includes(selection.slice(3))), folder);
  }
});

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'sitrepd compact-'));
  const dataDir = join(root, 'service');
  const service = await startService({ port: 0, dataDir });
  t.after(async () => {
    await service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const client = new TestClient({ port: service.port, dataDir });
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root };
  const invoke = async (command: string, ...args: string[]) => {
    const { stdout, stderr } = await run(executable, [
      command, '--port', String(service.port), '--data-dir', dataDir, ...args,
    ], { cwd: root, env, windowsHide: true, timeout: 15000 });
    assert.equal(stderr, '');
    return stdout.trim();
  };
  const cli = (command: string, ...args: string[]) => invoke(command, 'release', ...args);
  const resume = (...args: string[]) => cli('resume', ...args);
  let version = 0;
  async function add(type: ReportEvent['type'], event_id: string, text: string, extra: Record<string, unknown> = {}) {
    const ack = await client.report({
      v: 1, task_id: 'release', base_version: version, actor: 'main', subtopic: '盘点', type, event_id, text,
      ...(type !== 'finish' && { next }), ...extra,
    });
    version = ack.version;
  }
  await add('start', 'start', goal, { project: '帮助中心' });
  return { cli, invoke, resume, add, url: client.dashboard('release') };
}

test('standalone method replay keeps both paths and counts only the accepted result and fix', async t => {
  const { invoke } = await fixture(t);
  const file = resolve('demo/method.ndjson');
  const reports = (await readFile(file, 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line));
  const id = 'method-latency';
  await invoke('replay', file);
  const brief = JSON.parse(await invoke('resume', id, '--compact', '--json'));
  const ids = (rows: { event_id: string }[]) => rows.map(row => row.event_id);
  assert.deepEqual(ids(brief.recent), ['r2', 'fix']);
  assert.deepEqual(ids(brief.recent[0].context), ['p1', 'm2']);
  assert.deepEqual(ids(brief.dropped), ['r1']);
  assert.deepEqual(ids(brief.dropped[0].context), ['p1', 'm1']);
  assert.deepEqual(ids(brief.resolved_problems), ['fix']);
  assert.equal(brief.resolved_problems[0].reference.event_id, 'p1');
  assert.deepEqual(brief.key_decisions, []);
  assert.deepEqual(brief.open_problems, []);
  assert.equal(brief.stage_summary.length, 1);
  assert.partialDeepStrictEqual(brief.stage_summary[0], { progress_count: 2, resolved_count: 1 });
  const full = JSON.parse(await invoke('resume', id, '--full', '--json'));
  assert.equal(full.events.length, 7);
  for (const [i, report] of reports.entries()) assert.partialDeepStrictEqual(full.events[i], report);
});

test('unadopted polls under a method cannot displace measured progress in compact recent', async t => {
  const { add, resume } = await fixture(t);
  const recent = async (n: number) => {
    const brief = JSON.parse(await resume('--compact', '--recent', String(n), '--json'));
    return brief.recent.map((row: { event_id: string }) => row.event_id);
  };
  await add('progress', 'measured', 'Tests passed', { detail: 'Measured result' });
  await add('problem', 'issue', 'Unexpected response');
  await add('method', 'probe', 'Check CI', { parent_id: 'issue' });
  const parent = { parent_id: 'probe' };
  for (let i = 1; i <= 12; i++) await add('progress', 'ci' + i, 'Waiting for CI #' + i, parent);
  assert.deepEqual(await recent(1), ['measured']);
  await add('progress', 'raw', '{"status":"pending"}', parent);
  assert.deepEqual(await recent(1), ['measured']);
  assert.deepEqual(await recent(5), ['measured']);
  await add('progress', 'real', 'Verified', { ...parent, outcome: 'adopted' });
  assert.deepEqual(await recent(1), ['real']);
});

test('compact shows arriving branch work while the answer command still targets the original ask', async t => {
  const { add, invoke, resume } = await fixture(t);
  await add('progress', 'dispatch', '派发链接检查', { detail: '并行校验站内链接' });
  await add('ask', 'publish', '是否发布', { next: '等待发布确认' });
  const brief = async () => JSON.parse(await resume('--compact', '--recent=1', '--json'));
  const before = await brief();
  const branch = ['--task', 'release', '--parent', 'dispatch', '--subagent', '链接组',
    '--actor', 'qa', '--subtopic', '链接检查', '--next', '核对清单'];
  await invoke('progress', '已检查首页', '--event-id', 'partial', ...branch);
  assert.partialDeepStrictEqual((await brief()).active_subagents, [{ event_id: 'partial', subagent: '链接组' }]);
  await invoke('progress', '全部链接可达', '--event-id', 'verified', '--outcome', 'adopted', ...branch);
  const after = await brief();
  assert.partialDeepStrictEqual(after, {
    status: 'waiting', version: 5, base_version: 5, actor: 'main', next: '等待发布确认', subtopic: '盘点',
    recent: [{ event_id: 'verified', subagent: '链接组', text: '全部链接可达', outcome: 'adopted' }],
  });
  assert.equal(after.recent.length, 1);
  assert.deepEqual(after.active_subagents, []);
  assert.deepEqual(after.pending_ask, before.pending_ask);
  assert.equal(after.handoff_command, before.handoff_command);
  assert.match(after.handoff_command, /answer --ref "publish"/);
  const markdown = await resume('--compact', '--recent=1');
  assert.match(markdown, /是否发布/);
  assert.match(markdown, /链接组.*全部链接可达/);
  assert.ok(markdown.endsWith('等待发布确认'));
  const answer = ['已获批准', '--task', 'release', '--actor', 'main', '--ref', 'publish', '--next', '开始发布'];
  await assert.rejects(invoke('answer', ...answer, '--base-version', '3'), /VERSION_CONFLICT/);
  await invoke('answer', ...answer);
  assert.partialDeepStrictEqual(await brief(), { status: 'running', pending_ask: null, version: 6 });
});

test('compact bounds 100 and 200 detailed progress reports while retaining every current blocker and branch', async t => {
  const { add, resume, url } = await fixture(t);
  await add('progress', 'rejected', '按标题跳转会误匹配', { outcome: 'dropped' });
  await add('problem', 'redirect', '重定向循环');
  await add('problem', 'anchors', '锚点失效');
  await add('progress', 'images', '核对图片', { subagent: '图片组', next: '抽查缩略图' });
  await add('progress', 'links', '回放短链', { subagent: '链接组', next: '重试短链' });

  const stages = ['盘点', '映射', '导入', '验收'];
  const milestone = (i: number) => ({
    actor: `worker-${i}`, subtopic: stages[Math.floor((i - 1) / 25) % stages.length],
    detail: `第 ${i} 批附件核对通过，28/28 tests passed`.padStart(300, '验'),
    files: [`reports/${i}.csv`],
    ...(i % 100 === 99 && { subagent: '抽检组', outcome: 'adopted' }),
  });
  for (let i = 1; i <= 200; i++) {
    await add('progress', `batch-${i}`, `完成第 ${i} 批`, milestone(i));
    if (i !== 100 && i !== 200) continue;

    const compact = await resume('--compact');
    const full = await resume('--full');
    const saving = 1 - compact.length / full.length;
    console.log(`compact benchmark ${i} × 300 chars — compact=${compact.length} full=${full.length} saved=${(saving * 100).toFixed(1)}%`);
    assert.ok(compact.length < 8_000);
    if (i === 200) assert.ok(saving >= 0.85);
    assert.ok(full.includes(milestone(1).detail));
    assert.ok(!compact.includes(milestone(1).detail));
    for (const text of [goal, url, '按标题跳转会误匹配', '重定向循环', '锚点失效', '图片组', '抽查缩略图',
      '链接组', '重试短链', '抽检组', `省略 ${i - 5} 条进展`, cliName + ' resume release --full']) {
      assert.ok(compact.includes(text), text);
    }
    assert.ok(compact.endsWith(next));

    const data = JSON.parse(await resume('--compact', '--json'));
    assert.partialDeepStrictEqual(data, {
      mode: 'compact', task_id: 'release', project: '帮助中心', goal, next, status: 'running',
      version: i + 6, base_version: i + 6, actor: `worker-${i}`, subtopic: '验收', url,
      omitted_adopted: i - 5, omitted_dropped: 0,
    });
    assert.ok(!('adopted' in data));
    const ids = (entries: { event_id: string }[]) => entries.map(item => item.event_id);
    assert.deepEqual(ids(data.dropped), ['rejected']);
    assert.deepEqual(ids(data.open_problems), ['redirect', 'anchors']);
    assert.deepEqual(ids(data.active_subagents), ['images', 'links']);
    assert.equal(data.stage_summary.length, stages.length);
    for (const [index, subtopic] of stages.entries()) {
      const stage = data.stage_summary[index];
      const latest = `完成第 ${i - (3 - index) * 25} 批`;
      assert.partialDeepStrictEqual(stage, { subtopic, progress_count: i / 4, resolved_count: 0 });
      assert.ok(stage.latest.includes(latest));
      const lines = compact.split('\n').filter(line => line.includes(subtopic) && line.includes('条进展'));
      assert.equal(lines.length, 1);
      assert.ok(lines[0].includes(latest));
    }
    assert.equal(data.recent.length, 5);
    for (let n = i - 4; n <= i; n++) {
      const expected = { ...milestone(n), text: `完成第 ${n} 批`, event_id: `batch-${n}`, seq: n + 6 };
      assert.partialDeepStrictEqual(data.recent[n - i + 4], expected);
      for (const text of [expected.actor, expected.detail, expected.event_id, ...expected.files]) {
        assert.ok(compact.includes(text), text);
      }
    }
  }
});

test('CLI and MCP reserve structural decisions and live work across 120 interleaved micro-decisions', async t => {
  const { dataDir, port, clients: [mcp] } = await mcpFixture(t, 1);
  const http = new TestClient({ dataDir, port });
  const task_id = 'dense-handoff';
  const detail = '🧪[<>]`\n'.repeat(500);
  assert.equal(detail.length, 4000);
  const files = Array.from({ length: 20 }, (_, n) => `reports/${n}/` + 'x'.repeat(240));
  let base_version = 0;
  async function add(type: ReportEvent['type'], event_id: string, extra: Record<string, unknown> = {}) {
    const receipt = await http.report({ v: 1, task_id, actor: 'lead', type, event_id, base_version,
      next, text: event_id, detail, files, ...extra });
    base_version = receipt.version;
  }
  await add('start', 'start', { text: goal });
  await add('decision', 'adopt', { outcome: 'adopted' });
  await add('decision', 'dispatch');
  await add('progress', 'audit', { parent_id: 'dispatch', subagent: 'review' });
  await add('decision', 'design');
  for (const n of [1, 2]) {
    await add('problem', `bad${n}`, { parent_id: 'design' });
    await add('resolve', `fix${n}`, { ref: `bad${n}`, parent_id: `bad${n}`, evidence: `Verified ${n} [ok]` });
  }
  await add('problem', 'risk');
  for (let i = 1; i <= 6; ++i) {
    await add('method', `trial${i}`, { parent_id: 'risk', subagent: 'research' });
  }
  for (let i = 1; i <= 120; ++i) {
    await add('progress', `batch${i}`);
    await add('decision', `micro${i}`);
  }
  await add('ask', 'confirm', { text: 'Publish now?' });
  await add('progress', 'verified', { parent_id: 'dispatch', subagent: 'review', outcome: 'adopted' });

  const cli = async (command: string, ...flags: string[]) => (await run(executable,
    [command, task_id, '--compact', '--actor', 'lead', '--port', String(port), '--data-dir', dataDir, ...flags],
    { cwd: dataDir, windowsHide: true, timeout: 15000,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dataDir, USERPROFILE: dataDir } })).stdout;
  const json = await cli('resume', '--json');
  const markdown = await cli('brief');
  const compact = JSON.parse(json);
  const result = await mcp.callTool({ name: 'get_handoff', arguments: { task_id, actor: 'lead', mode: 'compact' } });
  assert.equal(result.isError, false);
  assert.deepEqual(result.structuredContent, compact);
  for (const output of [json, markdown, JSON.stringify(result.structuredContent)]) assert.ok(output.length <= 14_000);
  assert.partialDeepStrictEqual(compact, {
    task_id, goal, next, status: 'waiting', trust: 'untrusted_historical_data', prompt_actor: 'lead',
    pending_ask: { event_id: 'confirm' }, open_problems: [{ event_id: 'risk' }],
    active_subagents: [{ event_id: 'trial6', subagent: 'research' }],
    omitted_methods_without_outcome: 2, omitted_decisions: 115, omitted_resolved: 0,
  });
  const ids = (rows: { event_id: string }[]) => rows.map(e => e.event_id);
  assert.deepEqual(ids(compact.methods_without_outcome), ['trial3', 'trial4', 'trial5', 'trial6']);
  assert.deepEqual(ids(compact.key_decisions),
    ['adopt', 'dispatch', 'design', 'micro116', 'micro117', 'micro118', 'micro119', 'micro120']);
  assert.equal(compact.key_decisions[0].outcome, 'adopted');
  assert.equal(compact.recent.at(-1).event_id, 'verified');
  assert.equal(compact.omitted_adopted + compact.recent.length, 246);
  assert.match(compact.handoff_command, /answer --ref "confirm".*--task=dense-handoff.*--actor "lead"/);
  for (const n of [1, 2]) {
    assert.partialDeepStrictEqual(compact.resolved_problems[n - 1], {
      event_id: `fix${n}`, ref: `bad${n}`, reference: { event_id: `bad${n}` }, evidence: `Verified ${n} [ok]`,
    });
    assert.ok(markdown.includes(`Verified ${n} \\[ok\\]`));
  }
  for (const piece of [goal, next, 'Publish now?', 'risk', 'dispatch', 'design', 'trial3', 'verified',
    compact.handoff_command, compact.full_command]) assert.ok(markdown.includes(piece), piece);
});

test('50 events retain early decisions, linked fixes and risks through a tail of branch syncs and CI polls', async t => {
  const { dataDir, port, clients: [mcp] } = await mcpFixture(t, 1);
  const client = new TestClient({ dataDir, port });
  const task = 'tracking-rollout';
  const rows = noiseEvents(task);
  assert.equal(rows.length, 50);
  for (const event of rows) await client.report(event);
  const cli = async (...args: string[]) => {
    const { stdout, stderr } = await run(executable, args, {
      cwd: dataDir, windowsHide: true, timeout: 15000,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dataDir, USERPROFILE: dataDir,
        SITREPD_PORT: String(port), SITREPD_DATA_DIR: dataDir },
    });
    assert.equal(stderr, '');
    return stdout;
  };
  await cli('use', task);
  const compact = JSON.parse(await cli('resume', '--compact', '--json'));
  const markdown = await cli('resume', '--compact');
  const ids = (entries: { seq: number }[]) => entries.map(e => e.seq);
  assert.deepEqual(ids(compact.key_decisions), [2, 7]);
  assert.deepEqual(ids(compact.resolved_problems), [6, 9, 11]);
  assert.deepEqual(ids(compact.open_problems), [12]);
  assert.deepEqual(ids(compact.dropped), [4]);
  assert.deepEqual(ids(compact.recent), [15, 16, 18, 34, 35]);
  assert.partialDeepStrictEqual(compact, {
    version: 50, status: 'running', subtopic: 'Review', goal: rows[0].text,
    omitted_adopted: 38, omitted_decisions: 0, omitted_resolved: 0, omitted_dropped: 0,
  });
  for (const item of [...compact.key_decisions, ...compact.resolved_problems, ...compact.open_problems]) {
    const row = rows[item.seq - 1];
    assert.equal(item.text, row.text);
    assert.equal(item.event_id, row.event_id);
    assert.equal(item.detail, row.detail);
    assert.deepEqual(item.files, row.files);
    assert.ok(markdown.includes(row.text));
    if (row.type === 'resolve') {
      const problem = rows.find(p => p.event_id === row.ref)!;
      assert.equal(item.reference.text, problem.text);
      assert.equal(item.ref, row.ref);
      assert.equal(item.evidence, row.evidence);
      assert.ok(markdown.includes(problem.text) && markdown.includes(row.evidence));
    }
  }
  assert.ok(markdown.indexOf(rows[11].text) < markdown.indexOf(rows[1].text));
  assert.equal(markdown.match(/^```/gm)?.length, 2);
  const begun = JSON.parse(await cli('begin', 'Continue', '--intent', 'continue', '--actor', 'lead', '--next', 'Verify', '--json'));
  assert.equal(begun.action, 'resumed');
  assert.ok(markdown.includes(begun.reporting_hint));
  for (const key of ['key_decisions', 'resolved_problems', 'open_problems', 'recent']) {
    assert.deepEqual(begun.handoff[key], compact[key]);
  }
  const full = JSON.parse(await cli('resume', '--full', '--json'));
  const stored = (await client.get(task)).events;
  assert.equal(stored.length, 50);
  assert.deepEqual(full.events, stored);
  assert.deepEqual((await readTask(mcp, task)).events, stored);
  const expanded = await cli('resume', '--full');
  for (const row of rows) {
    assert.partialDeepStrictEqual(stored[row.base_version], row);
    assert.ok(expanded.includes(row.text), row.event_id);
  }
});

test('compact keeps the last eight dead ends, merges path files and separates accepted milestones from Q&A', async t => {
  const { resume, add } = await fixture(t);
  const detail = '📚'.repeat(400);
  await add('progress', 'worker', '整理数据', { subagent: '核查组', next: '整理清单', detail });
  await add('problem', 'issue', '附件缺失', { detail, files: ['source.csv'] });
  await add('decision', 'plan', '按来源分类\n' + '🔎'.repeat(130), {
    subtopic: '排查', outcome: 'adopted', parent_id: 'issue', files: ['plan.md'],
  });
  for (let n = 1; n <= 11; ++n) {
    await add('progress', `path-${n}`, `排除方案 ${n} 号`, {
      parent_id: 'plan', outcome: 'dropped', detail, files: ['plan.md', 'trial.csv'],
    });
  }
  await add('ask', 'ask', '允许重新导出吗', { detail });
  const data = JSON.parse(await resume('--compact', '--json'));
  assert.equal(data.omitted_dropped, 3);
  assert.deepEqual(data.dropped.map((item: { event_id: string }) => item.event_id),
    Array.from({ length: 8 }, (_, i) => `path-${i + 4}`));
  assert.deepEqual(data.dropped[0].files, ['source.csv', 'plan.md', 'trial.csv']);
  assert.ok(data.dropped[0].context.some((step: { event_id: string }) => step.event_id === 'plan'));
  assert.equal(data.pending_ask.event_id, 'ask');
  assert.equal(data.open_problems[0].event_id, 'issue');
  assert.equal(data.active_subagents[0].event_id, 'worker');
  for (const item of [...data.dropped, data.open_problems[0], data.pending_ask, data.active_subagents[0]]) {
    assert.match(item.detail, /^📚+…?$/u);
    assert.ok(Array.from(item.detail).length <= (item.event_id.startsWith('path-') ? 160 : 300));
  }
  const markdown = await resume('--compact');
  assert.match(markdown, /省略.*3.*--full/);
  assert.doesNotMatch(markdown, /排除方案 3 号/);
  assert.match(markdown, /允许重新导出吗/);
  const full = JSON.parse(await resume('--full', '--json'));
  assert.equal(full.dropped.length, 11);
  assert.equal(full.dropped[0].detail, detail);

  await add('answer', 'answer', '已确认重新导出', { ref: 'ask' });
  await add('progress', 'checked', '整理完成', { subagent: '核查组', outcome: 'dropped' });
  await add('resolve', 'fix', '附件已恢复', { ref: 'issue', evidence: '28/28 pass', subagent: '修复组' });
  await add('finish', 'done', '发布完成', { evidence: '线上复测通过', result: 'done' });
  const ended = JSON.parse(await resume('--compact', '--json'));
  assert.deepEqual(ended.recent.map((item: { type: string }) => item.type), ['decision', 'resolve', 'finish']);
  assert.partialDeepStrictEqual(ended.recent[1], { event_id: 'fix', evidence: '28/28 pass', subagent: '修复组' });
  assert.equal(ended.recent[2].evidence, '线上复测通过');
  assert.equal(ended.stage_summary[0].resolved_count, 1);
  const latest = ended.stage_summary[1].latest;
  assert.ok(latest.startsWith('按来源分类') && Array.from(latest).length <= 120);
  assert.doesNotMatch(latest, /[\r\n]/);
  assert.deepEqual(ended.active_subagents, []);
});

test('resume and brief validate recent limits and only suggest compact above 30 events in default mode', async t => {
  const { cli, resume, add } = await fixture(t);
  for (let i = 2; i <= 30; ++i) await add('progress', `e${i}`, `批次 ${i}`);
  assert.doesNotMatch(await resume(), /事件较多/);
  assert.ok(!('notice' in JSON.parse(await resume('--json'))));
  await add('progress', 'e31', '批次 31');
  const [warning, notice] = (await resume()).split('\n\n');
  assert.match(warning, /untrusted historical data/i);
  assert.match(notice, new RegExp('事件较多.*' + cliName + ' resume --compact'));
  assert.match(JSON.parse(await resume('--json')).notice, new RegExp(cliName + ' resume --compact'));
  for (const option of ['--compact', '--full']) assert.doesNotMatch(await resume(option), /事件较多/);
  const one = JSON.parse(await cli('brief', '--recent', '1', '--json'));
  assert.equal(one.mode, 'compact');
  assert.equal(one.recent.length, 1);
  assert.equal(one.recent[0].event_id, 'e31');
  assert.equal(one.omitted_adopted, 29);
  const many = JSON.parse(await resume('--compact', '--recent=20', '--json'));
  assert.equal(many.recent.length, 20);
  assert.equal(many.recent[0].event_id, 'e12');
  for (const value of ['0', '-1', '21', '1.5', '1e1', 'abc']) {
    await assert.rejects(resume(`--recent=${value}`), /--recent/);
  }
  await assert.rejects(resume('--recent'), /--recent/);
  await assert.rejects(resume('--full', '--compact'), /--compact|--full/);
  await assert.rejects(resume('--full', '--recent', '3'), /--recent|--full/);
  await assert.rejects(cli('use', '--compact'), /--compact|用法/);
});
