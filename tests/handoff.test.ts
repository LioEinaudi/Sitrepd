import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { StoredEvent, TaskState } from '../web/types.js';
import { executable, startService, TestClient } from './backend.js';

async function sandbox(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sitrepd workspace-')));
  const dataDir = join(root, 'data');
  const service = await startService({ dataDir });
  t.after(async () => {
    await service.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const port = service.port;
  const client = new TestClient({ dataDir, port });
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    HOME: root, USERPROFILE: root, TEMP: root, TMP: root, TMPDIR: root,
    SITREPD_PORT: String(port), SITREPD_DATA_DIR: dataDir,
  };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8', env });
  function cli(...args: string[]) {
    const result = spawnSync(executable, args, { cwd: root, windowsHide: true, encoding: 'utf8', timeout: 15_000, env });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr || 'Unexpected CLI failure');
    return result;
  }
  return { root, client, port, dataDir, git, cli };
}

async function workspace(t: TestContext) {
  const { root, client, port, dataDir, git, cli } = await sandbox(t);
  const data = { task_id: 'docs-move', port, data_dir: dataDir, actor: 'codex' };
  for (const task_id of [data.task_id, 'other', 'main', 'new']) {
    await client.report({ v: 1, task_id, event_id: 'open-' + task_id, type: 'start',
      actor: data.actor, base_version: 0, text: task_id, next: '继续',
      ...(task_id === 'other' && { project: '帮助中心迁移' }) });
  }
  function writePointer(dir: string, pointer: typeof data & { subtopic?: string }) {
    cli('use', pointer.task_id, '--workspace', dir, '--actor', pointer.actor,
      ...(pointer.subtopic ? ['--subtopic', pointer.subtopic] : []));
  }
  function readPointer(dir: string, repo = dir) {
    const status = cli('status', '--workspace', dir).stdout;
    const file = join(repo, '.sitrepd', 'current.json');
    const pointer = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
    assert.ok(status.includes('工作区任务 ' + (pointer?.task_id ?? '无')), status);
    return pointer;
  }
  const removePointer = (dir: string) => cli('untrack', '--workspace', dir);
  return { root, data, git, cli, writePointer, readPointer, removePointer };
}

for (const [task_id, phase] of [
  ['switch', 's2'], ['session-only', 's1'], ['boundary', 's'.repeat(64)], ['long', 's'.repeat(65)],
]) {
  test('旧会话主干阶段经子代理、跨进程续报和重新绑定后保持一致 · ' + task_id, async t => {
    const { root, client, cli } = await sandbox(t);
    let version = 0;
    async function report(type: string, fields: object) {
      await client.report({ v: 1, task_id, type, actor: 'main', text: type, next: '继续',
        base_version: version, event_id: 'e' + ++version, ...fields });
    }
    await report('start', task_id === 'session-only' ? { session: phase } : { subtopic: 'Phase 1' });
    cli('use', task_id);
    if (task_id !== 'session-only') await report('progress', { session: phase });
    await report('progress', { actor: 'worker', subagent: 'qa', session: 'other' });
    const cursor = await client.get(task_id, Number.MAX_SAFE_INTEGER);
    assert.deepEqual(cursor.events, []);
    assert.equal(cursor.subtopic, phase);
    assert.equal(JSON.parse(cli('resume', '--compact', '--json').stdout).subtopic, phase);
    // The binding still predates the external phase switch.
    cli('progress', '接力', '--next', '复核');
    const after = await client.get(task_id, version);
    const expected = phase.length <= 64 ? phase : undefined;
    assert.equal(after.subtopic, phase);
    assert.equal(after.events[0].subtopic, expected);
    cli('use', task_id);
    const pointer = JSON.parse(readFileSync(join(root, '.sitrepd', 'current.json'), 'utf8'));
    assert.equal(pointer.subtopic, expected);
    assert.equal(JSON.parse(cli('resume', '--compact', '--json').stdout).subtopic, phase);
  });
}

test('从任意子目录绑定仓库，保留原有排除规则，不改 .gitignore 或跨越嵌套仓库', async t => {
  const { root, data, writePointer, readPointer } = await workspace(t);
  const subdir = join(root, 'packages', 'docs');
  const exclude = join(root, '.git', 'info', 'exclude');
  mkdirSync(subdir, { recursive: true });
  mkdirSync(join(root, '.git', 'info'), { recursive: true });
  writeFileSync(exclude, '# local\r\n*.tmp');
  writeFileSync(join(root, '.gitignore'), '*.bak\n');
  assert.equal(readPointer(subdir, root), undefined);
  writePointer(subdir, data);
  assert.deepEqual(readPointer(root), data);
  const other = { ...data, task_id: 'other', project: '帮助中心迁移', subtopic: '验收' };
  writePointer(root, other);
  assert.deepEqual(readPointer(subdir, root), other);
  assert.equal(readFileSync(exclude, 'utf8'), '# local\r\n*.tmp\r\n/.sitrepd/\r\n');
  assert.equal(readFileSync(join(root, '.gitignore'), 'utf8'), '*.bak\n');
  const file = join(root, '.sitrepd', 'current.json');
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  mkdirSync(join(subdir, '.git'));
  assert.equal(readPointer(subdir), undefined);
  writePointer(subdir, data);
  assert.deepEqual(readPointer(root), other);
  assert.deepEqual(readPointer(subdir), data);
});

// Stale/live lock recovery and the critical section itself are covered in workspace.rs.
test('绑定、同步和移除拒绝符号链接锁，已送达的事件与本地阶段更新分开处理', async t => {
  const { root, data, cli, writePointer, readPointer, removePointer } = await workspace(t);
  const lock = join(root, '.sitrepd', 'current.json.lock');
  writePointer(root, data);
  const other = join(root, 'other');
  mkdirSync(other);
  symlinkSync(other, lock, 'junction');
  assert.throws(() => writePointer(root, data), /符号链接/);
  const result = cli('progress', '测试', '--next', '继续', '--subtopic', '验收');
  assert.match(result.stderr, /简报已送达，工作区阶段未同步。.*符号链接/);
  assert.throws(() => removePointer(root), /符号链接/);
  assert.deepEqual(readPointer(root), data);
});

test('Git 工作树使用共享 info/exclude，各自保留独立绑定', async t => {
  const { root, data, git, writePointer, readPointer } = await workspace(t);
  const main = join(root, 'main');
  const linked = join(root, 'linked');
  git('init', '-q', main);
  // Model the gitfile and commondir of a linked worktree without making commits.
  const common = join(main, '.git');
  const metadata = join(common, 'worktrees', 'linked');
  mkdirSync(metadata, { recursive: true });
  mkdirSync(linked);
  writeFileSync(join(linked, '.git'), `gitdir: ${metadata}\n`);
  writeFileSync(join(metadata, 'commondir'), '../..\n');
  writeFileSync(join(metadata, 'HEAD'), 'ref: refs/heads/linked\n');
  writeFileSync(join(metadata, 'gitdir'), join(linked, '.git') + '\n');
  writePointer(linked, data);
  assert.equal(readPointer(main), undefined);
  assert.equal(git('-C', linked, 'check-ignore', '.sitrepd/current.json').trim(), '.sitrepd/current.json');
  writePointer(main, { ...data, task_id: 'main' });
  assert.deepEqual(readPointer(linked), data);
  const rules = readFileSync(join(common, 'info', 'exclude'), 'utf8').split(/\r?\n/);
  assert.equal(rules.filter(rule => rule === '/.sitrepd/').length, 1);
});

test('已跟踪的指针和被 .gitignore 重新纳入的指针均不可读写', async t => {
  const { root, data, git, writePointer, readPointer, removePointer } = await workspace(t);
  git('init', '-q');
  const file = join(root, '.sitrepd', 'current.json');
  writeFileSync(join(root, '.gitignore'), '!/.sitrepd/\n');
  assert.throws(() => writePointer(root, data), /未确认/);
  assert.equal(existsSync(file), false);
  const tracked = JSON.stringify(data);
  writeFileSync(file, tracked);
  git('add', '-f', '--', '.sitrepd/current.json');
  writeFileSync(join(root, '.gitignore'), '/.sitrepd/\n');
  assert.throws(() => readPointer(root), /未确认/);
  assert.throws(() => writePointer(root, { ...data, task_id: 'new' }), /未确认/);
  assert.throws(() => removePointer(root), /未确认/);
  assert.equal(readFileSync(file, 'utf8'), tracked);
});

test('工作区指针拒绝无效内容和符号链接，显式重新绑定可修复损坏的文件', async t => {
  const { root, data, writePointer, readPointer, removePointer } = await workspace(t);
  writePointer(root, data);
  const file = join(root, '.sitrepd', 'current.json');
  for (const raw of ['{bad', ...[{ task_id: '..' }, { data_dir: '../other' }, { port: 65536 }, { token: 'secret' },
    { project: ' ' }, { project: 'x'.repeat(65) }]
    .map(patch => JSON.stringify({ ...data, ...patch }))]) {
    writeFileSync(file, raw);
    assert.throws(() => readPointer(root), /current.json 无效/);
    assert.throws(() => removePointer(root), /current.json 无效/);
    assert.equal(readFileSync(file, 'utf8'), raw);
  }
  writePointer(root, data);
  assert.deepEqual(readPointer(root), data);
  assert.equal(existsSync(join(root, '.git')), false);
  const other = join(root, 'other');
  mkdirSync(other);
  symlinkSync(join(root, '.sitrepd'), join(other, '.sitrepd'), 'junction');
  assert.throws(() => readPointer(other), /符号链接/);
  assert.throws(() => writePointer(other, { ...data, task_id: 'other' }), /符号链接/);
  assert.throws(() => removePointer(other), /符号链接/);
  assert.deepEqual(readPointer(root), data);
});

type Entry = Pick<StoredEvent, 'event_id' | 'actor' | 'seq' | 'detail' | 'type'> & { evidence?: string };
interface Brief extends Pick<TaskState, 'project' | 'version' | 'actor' | 'next' | 'status' | 'subtopic'> {
  base_version: number;
  adopted: { events: Entry[] }[];
  dropped: (Entry & { files: string[]; context: Entry[] })[];
  open_problems: Entry[];
  pending_ask: Entry | null;
  recent: Entry[];
  active_subagents: unknown[];
}

async function project(t: TestContext, rows: Record<string, unknown>[]) {
  const { client, cli } = await sandbox(t);
  const { task_id, parent_task, project } = rows[0];
  assert.ok(typeof task_id === 'string');
  if (parent_task) {
    await client.report({ v: 1, task_id: parent_task, project, event_id: 'prior-start',
      actor: 'codex', type: 'start', base_version: 0, text: '父任务', next: '继续' });
  }
  for (const row of rows) await client.report(row);
  const task = await client.get(task_id);
  const json = (): Brief => JSON.parse(cli('resume', task_id, '--json').stdout);
  const brief = json();
  const markdown = cli('resume', task_id).stdout.replace(/\r?\n$/, '');
  return { task, brief, markdown, json };
}

const fixture = (path: string) => readFileSync(path, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));

test('交接单保留采纳的并行结果、修复凭据与两条互不混淆的死胡同', async t => {
  const rows = fixture('demo/fusion.ndjson');
  const { brief, markdown, json } = await project(t, rows);
  assert.deepEqual(brief, json());
  assert.equal(brief.version, 15);
  assert.equal(brief.project, '帮助中心迁移');
  assert.equal(brief.base_version, 15);
  assert.deepEqual(brief.adopted.map(section => section.events.map(event => event.event_id)),
    [['e02'], ['e07'], ['e08', 'e10', 'e12', 'e15']]);
  assert.deepEqual(brief.dropped.map(item => item.event_id), ['e05', 'e14']);
  assert.deepEqual(brief.dropped.map(item => item.context.map(step => step.event_id)),
    [['e03', 'e04'], ['e08', 'e13']]);
  assert.match(markdown, /e03.*36 条旧链接失效.*e07.*36\/36/);
  assert.match(markdown, /链接检查.*862/);
  assert.match(markdown, /图片核验.*518/);
  assert.match(markdown, /按标题匹配文章.*6 条链接跳错页面/);
  assert.match(markdown, /试用模糊搜索扩展词.*8 个关键词误匹配/);
  assert.equal(brief.next, null);
});

test('交接标题中的项目名保留 JSON 原文并清理终端控制字符与 Markdown 链接', async t => {
  const title = '文档\n## [伪造](link)\x1b[0m';
  const { brief, markdown } = await project(t, [{ ...fixture('demo/fusion.ndjson')[0], project: title, parent_task: 'prior' }]);
  assert.equal(brief.project, title);
  assert.match(markdown, /项目 · 文档 .*伪造/);
  assert.match(markdown, /父任务 · prior/);
  assert.doesNotMatch(markdown, /\x1b|\n## \[伪造|\[伪造\]\(link\)/);
});

test('舍弃的 resolve 仍关联正确的 ref，合并祖先文件并保留未解决问题和待答 ID', async t => {
  const rows = [
    { type: 'start', text: '升级' },
    { type: 'decision', text: '替换索引', files: ['index.ts'] },
    { type: 'problem', text: '查询超时', files: ['query.ts'] },
    { type: 'resolve', ref: 'e3', parent_id: 'e2', outcome: 'dropped', text: '已回滚', detail: '延迟 +40%',
      evidence: '回归通过', files: ['index.ts', 'tests.ts'] },
    { type: 'problem', text: '缓存失效\n## 伪造标题\x1b[0m' },
    { type: 'ask', text: '是否扩容？' },
  ].map((row, n) => ({
    v: 1, actor: 'codex', task_id: 'search', session: 's1', base_version: n, event_id: 'e' + (n + 1), next: '等待答复', ...row,
  }));
  const { brief, markdown } = await project(t, rows);
  assert.equal(brief.subtopic, 's1');
  assert.equal(brief.status, 'waiting');
  assert.deepEqual(brief.adopted, []);
  assert.deepEqual(brief.dropped[0].files, ['query.ts', 'index.ts', 'tests.ts']);
  assert.deepEqual(brief.open_problems.map(item => item.event_id), ['e5']);
  assert.equal(brief.pending_ask?.event_id, 'e6');
  assert.match(markdown, /替换索引.*查询超时.*已回滚.*延迟 \+40%.*回归通过/);
  assert.match(markdown, /--parent e5 \/ --ref e5/);
  assert.match(markdown, /是否扩容？.*--ref e6/);
  assert.doesNotMatch(markdown, /\x1b|\n## 伪造/);
  assert.ok(markdown.endsWith('等待答复'));
});

test('纯 v1 交接没有臆测分支结局，保留问答和验证证据', async t => {
  const { brief, markdown } = await project(t, fixture('tests/fixtures/legacy.ndjson'));
  assert.deepEqual(brief.dropped, []);
  assert.equal(brief.pending_ask, null);
  assert.equal(brief.adopted.length, 1);
  assert.match(markdown, /e06.*目录按入职流程排列.*e07.*用户选择/);
  assert.match(markdown, /e03.*e05.*离线打开目录/);
});

test('按全局顺序保留最近五条里程碑的完整详情，另列最近五条非 start 事件', async t => {
  const rows = fixture('demo/fusion.ndjson');
  const prefix = '📚'.repeat(240);
  for (const row of rows) row.detail = prefix + ' ' + row.event_id + ' 28/28 tests passed';
  // Revisit an earlier stage so grouping cannot determine recency.
  rows[14].subtopic = rows[1].subtopic;
  rows[14].actor = 'claude-code';
  rows[13].actor = 'reviewer';
  rows[13].files = ['search.txt'];
  const { brief, markdown } = await project(t, rows);
  const milestones = brief.adopted.flatMap(group => group.events).sort((a, b) => a.seq - b.seq);
  assert.deepEqual(milestones.map(item => item.seq), [2, 7, 8, 10, 12, 15]);
  assert.equal(milestones[0].detail, prefix + '…');
  for (const item of milestones.slice(1)) assert.equal(item.detail, rows[item.seq - 1].detail);
  assert.equal(brief.actor, 'claude-code');
  assert.equal(milestones.at(-1)?.actor, 'claude-code');
  assert.deepEqual(brief.recent.map(item => item.seq), [11, 12, 13, 14, 15]);
  assert.partialDeepStrictEqual(brief.recent[3], {
    seq: 14, event_id: 'e14', type: 'progress', actor: 'reviewer', subagent: '搜索测试',
    subtopic: rows[13].subtopic, text: rows[13].text, detail: rows[13].detail, files: ['search.txt'], outcome: 'dropped',
  });
  assert.equal(brief.recent[4].evidence, rows[14].evidence);
  assert.deepEqual((await project(t, rows.slice(0, 1))).brief.recent, []);
  assert.match(markdown, /e07.*by codex.*28\/28 tests passed/);
  assert.match(markdown, /#15 .*e15.*by claude-code.*28\/28 tests passed/);
  assert.match(markdown, /e14.*by reviewer/);
  assert.doesNotMatch(markdown, /e02 28\/28 tests passed/);
});

// resume.rs also feeds pre-upgrade snapshots without outcome or subtopic to the renderer.
test('子代理 resolve 默认采纳，交接单不再列为进行中', async t => {
  const rows = fixture('tests/fixtures/legacy.ndjson').slice(0, 5);
  rows[4].subagent = '链接';
  const { task, brief, markdown } = await project(t, rows);
  assert.equal(task.subagent_states!.链接.outcome, 'adopted');
  assert.ok(!('outcome' in task.last_event), 'normalizing the snapshot must not change the event');
  const fixes = brief.adopted.flatMap(group => group.events).filter(event => event.type === 'resolve');
  assert.deepEqual(fixes.map(event => event.event_id), ['e05']);
  assert.deepEqual(brief.active_subagents, []);
  assert.match(markdown, /e05.*链接.*离线打开目录/);
  assert.doesNotMatch(markdown, /Active Sub-Agents/);

  rows[4].outcome = 'dropped';
  const dropped = await project(t, rows);
  assert.equal(dropped.task.subagent_states!.链接.outcome, 'dropped');
  assert.equal(dropped.brief.dropped[0].event_id, 'e05');
});

test('只列活跃分支最新状态，迟到的子代理不改变主干阶段、汇报者与下一步', async t => {
  const rows = fixture('demo/fusion.ndjson').slice(0, 14);
  const main = rows[7];
  const late = { ...rows[13], actor: 'worker', outcome: undefined, subtopic: '旧阶段', next: '检查索引' };
  rows[13] = late;
  rows[11].outcome = 'dropped';
  const { brief, markdown } = await project(t, rows);
  assert.equal(brief.actor, main.actor);
  assert.equal(brief.next, main.next);
  assert.equal(brief.subtopic, main.subtopic);
  assert.equal(brief.active_subagents.length, 1);
  assert.partialDeepStrictEqual(brief.active_subagents[0], {
    subagent: late.subagent, actor: late.actor, seq: 14, event_id: late.event_id, text: late.text, next: late.next,
  });
  assert.match(markdown, /## 🤖 进行中的子代理分支（Active Sub-Agents）/);
  assert.match(markdown, /e14.*搜索测试.*检查索引/);
  assert.ok(markdown.endsWith(main.next));
  assert.doesNotMatch((await project(t, rows.slice(0, 12))).markdown, /Active Sub-Agents/);
});
