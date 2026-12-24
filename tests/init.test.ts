import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync,
  statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { executable } from './backend.js';

const begin = '<!-- sitrepd:begin -->';
const end = '<!-- sitrepd:end -->';
const read = (path: string) => readFileSync(path, 'utf8');

function fixture(t: TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'sitrepd init-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, 'workspace');
  mkdirSync(join(cwd, '.git'), { recursive: true });
  const run = (...args: string[]) => execFileSync(executable, ['init', ...args], {
    cwd, encoding: 'utf8', stdio: 'pipe', windowsHide: true, timeout: 10_000,
    env: { HOME: home, USERPROFILE: home, TMP: home, TEMP: home, TMPDIR: home,
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  });
  return { home, cwd, run, agents: join(cwd, 'AGENTS.md'), claude: join(cwd, 'CLAUDE.md') };
}

test('init 预览不落盘，默认创建两份项目规则，重复执行跳过写入', t => {
  const { cwd, run, agents, claude } = fixture(t);
  const preview = run('--dry-run');
  assert.deepEqual(readdirSync(cwd), ['.git']);
  const created = run();
  assert.match(created, /Git/i);
  const block = read(agents);
  assert.equal(read(claude), block);
  assert.ok(preview.includes(block.trimEnd()));
  for (const term of [begin, end, '## Sitrepd Continuous Task Tracking', '.sitrepd/current.json',
    'sitrepd resume --compact', 'CLI-generated command', 'linked follow-up', '`finish` only when the user explicitly']) {
    assert.ok(block.includes(term), term);
  }
  assert.match(block, /sitrepd begin .*--actor .*--intent auto --json/);
  assert.ok(block.includes('.sitrepd/config.json'));
  const points = block.split(/\r?\n/).filter(line => line.startsWith('- '));
  assert.ok(points.length >= 10 && points.length <= 14);
  assert.ok(Buffer.byteLength(block.trimEnd().replace(/\r?\n/g, '\r\n')) <= 3072);
  for (const term of ['Why this task?', 'What did we decide', 'What did we try', 'What shipped',
    'What does the next agent need?', '--subtopic', '--detail', 'decision', '--parent <problem_id>',
    'method', '--parent <method_id>', '--outcome dropped', 'resolve --ref <problem_id> --evidence', '--subagent <name> --parent <dispatch_event_id>',
    'sitrepd ask', 'goal_mismatch', '--intent parallel', '--expect-task', 'your own `--actor`',
    'commits', 'pushes', 'CI polling', 'raw JSON', 'session resumes', 'tool calls', '2–4 nodes',
    'get_handoff', 'dispatch receipt', 'sitrepd flush', 'original service', 'only active one',
    'sitrepd rollover', '--request-id', '--base-version', '--expect-database']) {
    assert.ok(block.includes(term), term);
  }
  assert.doesNotMatch(block, /SITREPD_TASK|--(?:port|data-dir|parent-task)/);
  const stamp = new Date('2001-01-01T00:00:00Z');
  for (const file of [agents, claude]) utimesSync(file, stamp, stamp);
  const repeat = run('--agents', '--claude');
  for (const file of [agents, claude]) {
    assert.ok(preview.includes(file));
    assert.ok(created.includes('created ' + file));
    assert.ok(repeat.includes('up-to-date ' + file));
    assert.equal(statSync(file).mtimeMs, stamp.getTime());
    assert.equal(read(file), block);
  }
  assert.ok(existsSync(join(cwd, '.sitrepd/managed.json')));
  assert.ok(!existsSync(join(cwd, '.sitrepd/config.json')));
});

test('init 从子目录选取最近的 Git 根，单选宿主时只追加指定文件', t => {
  const { cwd, run } = fixture(t);
  const repo = join(cwd, 'nested repo');
  const child = join(repo, 'src');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(child);
  const header = '# 项目规则\n\n请保留此行';
  const agents = join(repo, 'AGENTS.md'), claude = join(repo, 'CLAUDE.md');
  for (const file of [agents, claude]) writeFileSync(file, header);
  assert.ok(run('--workspace', child, '--agents').includes('updated ' + agents));
  assert.equal(read(claude), header);
  const appended = read(agents);
  assert.ok(appended.startsWith(header + '\n'));
  assert.ok(appended.includes(begin) && appended.trimEnd().endsWith(end));
  assert.ok(run('--workspace', child, '--claude').includes('updated ' + claude));
  assert.equal(read(claude), appended);
  assert.equal(read(agents), appended);
  assert.deepEqual(readdirSync(child), []);
  assert.deepEqual(readdirSync(cwd).sort(), ['.git', 'nested repo']);
});

test('init 幂等升级 v0.3.1 围栏，保留 BOM、CRLF、用户前后文及末尾空格', t => {
  const { run, agents, claude, cwd } = fixture(t);
  run('--claude');
  const block = read(claude).trimEnd().replace(/\r?\n/g, '\r\n');
  const prefix = '\uFEFF# 规则\r\n\r\n', suffix = '\r\n\r\n## 其他\r\n保留  ';
  const old = prefix + read('tests/fixtures/v0.3.1-block.txt').trimEnd().replace(/\r?\n/g, '\r\n') + suffix;
  writeFileSync(agents, old);
  run('--agents', '--dry-run');
  assert.equal(read(agents), old);
  assert.ok(run('--agents').includes('updated ' + agents));
  assert.equal(read(agents), prefix + block + suffix);
  assert.ok(run('--agents').includes('up-to-date ' + agents));
  assert.equal(read(agents), prefix + block + suffix);
  assert.equal(JSON.parse(read(join(cwd, '.sitrepd/managed.json')))['fence:AGENTS.md'], undefined);
});

test('init records each separator once and retains it through a managed upgrade', t => {
  const { run, agents, claude, cwd } = fixture(t);
  const managed = join(cwd, '.sitrepd/managed.json');
  const hash = (text: string) => createHash('sha256').update(text).digest('hex');
  writeFileSync(agents, 'note');
  writeFileSync(claude, 'note\r\n');
  run();
  const first = read(managed);
  const entries = JSON.parse(first);
  const block = read(agents).slice('note\n\n'.length, -1);
  assert.equal(entries['AGENTS.md'], hash(block));
  assert.equal(entries['CLAUDE.md'], hash(block));
  for (const [name, left, right] of [['AGENTS.md', '\n\n', '\n'], ['CLAUDE.md', '\r\n', '\r\n']]) {
    assert.deepEqual(JSON.parse(entries['fence:' + name]), {
      version: 1, existed: true, left_sep: left, right_sep: right,
      orig_head_sha: hash('note' + right.repeat(2)), orig_tail_sha: hash(right),
    });
  }
  writeFileSync(agents, 'note\n\n' + read('tests/fixtures/v0.4.0-block.txt').trimEnd().replaceAll('\r\n', '\n') + '\n');
  run();
  assert.equal(read(agents), 'note\n\n' + block + '\n');
  assert.equal(read(managed), first);
});

for (const version of ['v0.4.0', 'pr28', 'pre-rollover']) {
  test(`init upgrades the ${version} block without a managed record and protects edits`, t => {
    const { run, agents, cwd } = fixture(t);
    const old = read(`tests/fixtures/${version}-block.txt`).replace(/\r?\n/g, '\r\n');
    assert.equal(existsSync(join(cwd, '.sitrepd/managed.json')), false);
    const edited = old.replace('What did we try', 'Custom guidance');
    writeFileSync(agents, edited);
    assert.throws(() => run('--agents'), /conflict/);
    assert.equal(read(agents), edited);
    writeFileSync(agents, old);
    assert.ok(run('--agents').includes('updated ' + agents));
    assert.match(read(agents), /method.*--parent <method_id>/);
    assert.match(read(agents), /sitrepd flush/);
    assert.match(read(agents), /sitrepd rollover/);
    assert.ok(run('--agents').includes('up-to-date ' + agents));
  });
}

test('init 拒绝缺失、倒置或重复的围栏，不覆盖原始规则', t => {
  const { run, agents } = fixture(t);
  for (const markers of [[begin], [end], [end, begin], [begin, end, begin, end]]) {
    const original = markers.join('\n用户规则\n');
    writeFileSync(agents, original);
    assert.throws(() => run('--agents'));
    assert.throws(() => run('--agents', '--force'));
    assert.equal(read(agents), original);
  }
});

test('init 拒绝符号链接，不写入外部目标或留下部分更新', t => {
  const { home, run, agents, claude } = fixture(t);
  const dir = join(home, 'outside');
  mkdirSync(dir);
  const outside = join(dir, 'rules.md');
  writeFileSync(outside, 'private');
  try {
    symlinkSync(outside, claude, 'file');
  } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    // Directory junctions work on Windows without the file symlink privilege.
    symlinkSync(dir, claude, 'junction');
  }
  assert.throws(() => run(), /符号链接|普通文件/);
  assert.equal(read(outside), 'private');
  assert.ok(!existsSync(agents));
});
