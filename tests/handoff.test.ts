import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { test, type TestContext } from 'node:test';
import { advance, parseEvent, type StoredEvent, type TaskState } from '../src/protocol.js';
import { buildBrief, formatBrief } from '../src/resume.js';
import { readPointer, removePointer, syncSubtopic, writePointer } from '../src/workspace.js';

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

test('绑定、同步和移除都能回收已退出进程的锁及超时锁', t => {
  const { root, data } = workspace(t);
  const lock = join(root, '.sitrepd', 'current.json.lock');
  mkdirSync(join(root, '.sitrepd'));
  const pid = Number(execFileSync(process.execPath, ['-p', 'process.pid'], { cwd: root, windowsHide: true }));
  const old = new Date(Date.now() - 30_000);
  for (const stale of [
    () => writeFileSync(lock, JSON.stringify({ pid, created_at: Date.now() })),
    () => writeFileSync(lock, String(pid)), // pre-upgrade lock
    () => {
      writeFileSync(lock, JSON.stringify({ pid: process.pid, created_at: Date.now() }));
      utimesSync(lock, old, old);
    },
    () => {
      writeFileSync(lock, '{');
      utimesSync(lock, old, old);
    },
  ]) {
    stale();
    writePointer(root, data);
    assert.deepEqual(readPointer(root), data);
    assert.ok(!existsSync(lock));
    stale();
    syncSubtopic(root, data, '验收');
    assert.equal(readPointer(root)?.subtopic, '验收');
    assert.ok(!existsSync(lock));
    stale();
    assert.equal(removePointer(root), true);
    assert.ok(!existsSync(lock));
  }
});

test('保留新鲜的活锁和未写完的锁，拒绝符号链接锁', t => {
  const { root, data } = workspace(t);
  const lock = join(root, '.sitrepd', 'current.json.lock');
  writePointer(root, data);
  for (const raw of [JSON.stringify({ pid: process.ppid, created_at: Date.now() }), '']) {
    writeFileSync(lock, raw);
    assert.throws(() => removePointer(root), { code: 'EEXIST' });
    assert.equal(readFileSync(lock, 'utf8'), raw);
    assert.deepEqual(readPointer(root), data);
    unlinkSync(lock);
  }
  const other = join(root, 'other');
  mkdirSync(other);
  symlinkSync(other, lock, 'junction');
  assert.throws(() => writePointer(root, data), /符号链接/);
  assert.throws(() => syncSubtopic(root, data, '验收'), /符号链接/);
  assert.throws(() => removePointer(root), /符号链接/);
  assert.deepEqual(readPointer(root), data);
});

test('释放锁时只删除本次持有的锁，容忍锁已消失或换主', t => {
  const { root, data } = workspace(t);
  const lock = join(root, '.sitrepd', 'current.json.lock');
  writePointer(root, data);
  // The expected task ID is read inside the critical section.
  for (const replace of [false, true]) {
    const expected = {
      ...data,
      get task_id() {
        const owner = JSON.parse(readFileSync(lock, 'utf8'));
        assert.equal(owner.pid, process.pid);
        assert.ok(Number.isSafeInteger(owner.created_at));
        assert.ok(owner.nonce);
        if (process.platform !== 'win32') assert.equal(statSync(lock).mode & 0o777, 0o600);
        unlinkSync(lock);
        if (replace) writeFileSync(lock, JSON.stringify({ ...owner, nonce: 'successor' }));
        return data.task_id;
      },
    };
    syncSubtopic(root, expected, '验收');
    if (replace) assert.equal(JSON.parse(readFileSync(lock, 'utf8')).nonce, 'successor');
    else assert.ok(!existsSync(lock));
  }
});

test('阶段回执抵达前已改绑、取消或损坏的指针不会被覆盖或重建', t => {
  const { root, data } = workspace(t);
  const file = join(root, '.sitrepd', 'current.json');
  for (const change of [{ task_id: 'another' }, { port: 5181 }, { data_dir: join(root, 'other') }]) {
    const changed = { ...data, ...change };
    writePointer(root, changed);
    syncSubtopic(root, data, '验收');
    assert.deepEqual(readPointer(root), changed);
  }
  removePointer(root);
  syncSubtopic(root, data, '验收');
  assert.equal(readPointer(root), undefined);
  writeFileSync(file, '{bad');
  assert.throws(() => syncSubtopic(root, data, '验收'), /无效/);
  assert.equal(readFileSync(file, 'utf8'), '{bad');
  writePointer(root, data);
  syncSubtopic(root, data, '验收');
  assert.deepEqual(readPointer(root), { ...data, subtopic: '验收' });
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

function projection(rows: Record<string, unknown>[]) {
  let state: TaskState | undefined;
  const events: StoredEvent[] = [];
  for (const row of rows) {
    const event = { ...parseEvent(row), seq: events.length + 1, received_at: '2026-01-01T00:00:00.000Z' };
    state = advance(state, event);
    events.push(event);
  }
  assert.ok(state);
  return { ...state, events };
}

function project(rows: Record<string, unknown>[]) {
  const task = projection(rows);
  return buildBrief(task, `http://127.0.0.1:5180/?task=${task.task_id}`);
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

test('按全局顺序保留最近五条里程碑的完整详情，另列最近五条非 start 事件', () => {
  const rows = fixture('demo/fusion.ndjson');
  const prefix = '📚'.repeat(240);
  for (const row of rows) row.detail = prefix + ' ' + row.event_id + ' 28/28 tests passed';
  // Revisit an earlier stage so grouping cannot determine recency.
  rows[14].subtopic = rows[1].subtopic;
  rows[14].actor = 'claude-code';
  rows[13].actor = 'reviewer';
  rows[13].files = ['search.txt'];
  const brief = project(rows);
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
  assert.deepEqual(project(rows.slice(0, 1)).recent, []);
  const markdown = formatBrief(brief);
  assert.match(markdown, /e07.*by codex.*28\/28 tests passed/);
  assert.match(markdown, /#15 .*e15.*by claude-code.*28\/28 tests passed/);
  assert.match(markdown, /e14.*by reviewer/);
  assert.doesNotMatch(markdown, /e02 28\/28 tests passed/);
});

test('子代理 resolve 默认采纳，新旧快照的交接单都不再列为进行中', () => {
  const rows = fixture('tests/fixtures/legacy.ndjson').slice(0, 5);
  rows[4].subagent = '链接';
  const task = projection(rows);
  assert.equal(task.subagent_states!.链接.outcome, 'adopted');
  assert.ok(!('outcome' in task.last_event), 'normalizing the snapshot must not change the event');

  const old = structuredClone(task);
  delete old.subagent_states!.链接.outcome;
  for (const state of [task, old]) {
    const brief = buildBrief(state, 'http://localhost/');
    const fixes = brief.adopted.flatMap(group => group.events).filter(event => event.type === 'resolve');
    assert.deepEqual(fixes.map(event => event.event_id), ['e05']);
    assert.deepEqual(brief.active_subagents, []);
    const markdown = formatBrief(brief);
    assert.match(markdown, /e05.*链接.*离线打开目录/);
    assert.doesNotMatch(markdown, /Active Sub-Agents/);
  }

  rows[4].outcome = 'dropped';
  const dropped = projection(rows);
  assert.equal(dropped.subagent_states!.链接.outcome, 'dropped');
  assert.equal(buildBrief(dropped, 'http://localhost/').dropped[0].event_id, 'e05');
});

test('只列活跃分支最新状态，迟到的子代理不改变主干阶段、汇报者与下一步', () => {
  const rows = fixture('demo/fusion.ndjson').slice(0, 14);
  const main = rows[7];
  const late = { ...rows[13], actor: 'worker', outcome: undefined, subtopic: '旧阶段', next: '检查索引' };
  rows[13] = late;
  rows[11].outcome = 'dropped';
  const task = projection(rows);
  const brief = buildBrief(task, 'http://localhost/');
  assert.equal(brief.actor, main.actor);
  assert.equal(brief.next, main.next);
  assert.equal(brief.subtopic, main.subtopic);
  assert.equal(brief.active_subagents.length, 1);
  assert.partialDeepStrictEqual(brief.active_subagents[0], {
    subagent: late.subagent, actor: late.actor, seq: 14, event_id: late.event_id, text: late.text, next: late.next,
  });
  const markdown = formatBrief(brief);
  assert.match(markdown, /## 🤖 进行中的子代理分支（Active Sub-Agents）/);
  assert.match(markdown, /e14.*搜索测试.*检查索引/);
  assert.ok(markdown.endsWith(main.next));
  assert.equal(buildBrief({ ...task, subtopic: undefined }, 'http://localhost/').subtopic, main.subtopic);
  assert.doesNotMatch(formatBrief(project(rows.slice(0, 12))), /Active Sub-Agents/);
});

test('续单、取消追踪与接力命令仅包含安全的非默认服务参数', () => {
  const rows = fixture('tests/fixtures/legacy.ndjson');
  const done = projection(rows);
  const running = projection(rows.slice(0, 2));
  const waiting = projection(rows.slice(0, 6));
  const url = 'http://localhost/';
  const defaults = { port: 4317, dataDir: join(homedir(), '.local', 'share', 'sitrepd'), workspace: '.' };
  assert.doesNotMatch(formatBrief(buildBrief(done, url, true, defaults)), /--port|--data-dir|--workspace/);
  const root = parse(process.cwd()).root;
  const context = { port: 5180, dataDir: join(root, '本机 数据'), workspace: join(root, '工作 区') };
  const suffix = ` --port 5180 --data-dir "${context.dataDir}" --workspace "${context.workspace}"`;
  const ended = buildBrief(done, url, true, context);
  assert.ok(ended.follow_up_hint?.command.endsWith(suffix));
  assert.ok(formatBrief(ended).includes('sitrepd untrack' + suffix));
  for (const task of [running, waiting]) {
    const markdown = formatBrief(buildBrief(task, url, true, context));
    assert.ok(markdown.includes('SITREPD_TASK=' + task.task_id));
    assert.ok(markdown.includes('--task=' + task.task_id));
    assert.ok(markdown.includes(suffix));
  }
  for (const unsafe of ['" && foo', '\nfoo', '`foo`', '$(foo)', '%foo%', '!foo!', '^foo', '|foo', ';foo']) {
    const options = { ...context, workspace: join(root, unsafe), dataDir: join(root, unsafe) };
    const brief = buildBrief(done, url, true, options);
    assert.match(brief.follow_up_hint!.command, /--data-dir "<[^>]+>" --workspace "<[^>]+>"/);
    assert.doesNotMatch(formatBrief(brief), /foo/);
    assert.doesNotMatch(formatBrief(buildBrief(running, url, true, options)), /foo/);
  }
});
