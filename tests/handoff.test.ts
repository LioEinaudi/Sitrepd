import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { advance, parseEvent, type StoredEvent, type TaskState } from '../src/protocol.js';
import { buildBrief, formatBrief } from '../src/resume.js';
import { readPointer, removePointer, writePointer } from '../src/workspace.js';

function workspace(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'sitrepd workspace-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = { task_id: 'docs-move', port: 5180, data_dir: join(root, 'data'), actor: 'codex' };
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8', env });
  return { root, data, git };
}

test('从任意子目录绑定仓库，保留原有排除规则，不改 .gitignore 或跨越嵌套仓库', t => {
  const { root, data } = workspace(t);
  const subdir = join(root, 'packages', 'docs');
  const exclude = join(root, '.git', 'info', 'exclude');
  mkdirSync(subdir, { recursive: true });
  mkdirSync(join(root, '.git', 'info'), { recursive: true });
  writeFileSync(exclude, '# local\r\n*.tmp');
  writeFileSync(join(root, '.gitignore'), '*.bak\n');
  assert.equal(readPointer(subdir), undefined);
  writePointer(subdir, data);
  assert.deepEqual(readPointer(root), data);
  const other = { ...data, task_id: 'other', project: '帮助中心迁移', subtopic: '验收' };
  writePointer(root, other);
  assert.deepEqual(readPointer(subdir), other);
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

test('Git 工作树使用共享 info/exclude，各自保留独立绑定', t => {
  const { root, data, git } = workspace(t);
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

test('已跟踪的指针和被 .gitignore 重新纳入的指针均不可读写', t => {
  const { root, data, git } = workspace(t);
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

test('工作区指针拒绝无效内容和符号链接，显式重新绑定可修复损坏的文件', t => {
  const { root, data } = workspace(t);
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

function project(rows: Record<string, unknown>[]) {
  let state: TaskState | undefined;
  const events: StoredEvent[] = [];
  for (const row of rows) {
    const event = { ...parseEvent(row), seq: events.length + 1, received_at: '2026-01-01T00:00:00.000Z' };
    state = advance(state, event);
    events.push(event);
  }
  assert.ok(state);
  return buildBrief({ ...state, events }, `http://127.0.0.1:5180/?task=${state.task_id}`);
}

const fixture = (path: string) => readFileSync(path, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));

test('交接单保留采纳的并行结果、修复凭据与两条互不混淆的死胡同', () => {
  const rows = fixture('demo/fusion.ndjson');
  const brief = project(rows);
  assert.deepEqual(brief, project(rows));
  assert.equal(brief.version, 15);
  assert.equal(brief.project, '帮助中心迁移');
  assert.equal(brief.base_version, 15);
  assert.deepEqual(brief.adopted.map(section => section.events.map(event => event.event_id)),
    [['e02'], ['e07'], ['e08', 'e10', 'e12', 'e15']]);
  assert.deepEqual(brief.dropped.map(item => item.event_id), ['e05', 'e14']);
  assert.deepEqual(brief.dropped.map(item => item.context.map(step => step.event_id)),
    [['e03', 'e04'], ['e08', 'e13']]);
  const markdown = formatBrief(brief);
  assert.match(markdown, /e03.*36 条旧链接失效.*e07.*36\/36/);
  assert.match(markdown, /链接检查.*862/);
  assert.match(markdown, /图片核验.*518/);
  assert.match(markdown, /按标题匹配文章.*6 条链接跳错页面/);
  assert.match(markdown, /试用模糊搜索扩展词.*8 个关键词误匹配/);
  assert.equal(brief.next, null);
});

test('交接标题中的项目名保留 JSON 原文并清理终端控制字符与 Markdown 链接', () => {
  const title = '文档\n## [伪造](link)\x1b[0m';
  const brief = project([{ ...fixture('demo/fusion.ndjson')[0], project: title, parent_task: 'prior' }]);
  assert.equal(brief.project, title);
  const markdown = formatBrief(brief);
  assert.match(markdown, /项目 · 文档 .*伪造/);
  assert.match(markdown, /父任务 · prior/);
  assert.doesNotMatch(markdown, /\x1b|\n## \[伪造|\[伪造\]\(link\)/);
});

test('舍弃的 resolve 仍关联正确的 ref，合并祖先文件并保留未解决问题和待答 ID', () => {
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
  const brief = project(rows);
  assert.equal(brief.subtopic, 's1');
  assert.equal(brief.status, 'waiting');
  assert.deepEqual(brief.adopted, []);
  assert.deepEqual(brief.dropped[0].files, ['query.ts', 'index.ts', 'tests.ts']);
  assert.deepEqual(brief.open_problems.map(item => item.event_id), ['e5']);
  assert.equal(brief.pending_ask?.event_id, 'e6');
  const markdown = formatBrief(brief);
  assert.match(markdown, /替换索引.*查询超时.*已回滚.*延迟 \+40%.*回归通过/);
  assert.match(markdown, /--parent e5 \/ --ref e5/);
  assert.match(markdown, /是否扩容？.*--ref e6/);
  assert.doesNotMatch(markdown, /\x1b|\n## 伪造/);
  assert.ok(markdown.endsWith('等待答复'));
});

test('纯 v1 交接没有臆测分支结局，保留问答和验证证据', () => {
  const brief = project(fixture('tests/fixtures/legacy.ndjson'));
  assert.deepEqual(brief.dropped, []);
  assert.equal(brief.pending_ask, null);
  assert.equal(brief.adopted.length, 1);
  assert.match(formatBrief(brief), /e06.*目录按入职流程排列.*e07.*用户选择/);
  assert.match(formatBrief(brief), /e03.*e05.*离线打开目录/);
});
