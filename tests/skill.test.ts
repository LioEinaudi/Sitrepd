import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { link, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { executable } from './backend.js';

const source = await readFile(new URL('../../skills/agent-report/SKILL.md', import.meta.url));
const destination = (dir: string, host: string) => join(dir, host, 'skills', 'agent-report', 'SKILL.md');

test('project instructions and the host guide share the bundled reporting standard', async () => {
  const guide = (text: string) => text.replaceAll('\r\n', '\n')
    .match(/五个核心问题\n[\s\S]+?\n续报命令[^\n]+/)?.[0];
  const standard = guide(source.toString());
  assert.ok(standard);
  for (const file of ['examples/project-instructions.md', 'docs/zh/hosts.md']) {
    assert.equal(guide(await readFile(file, 'utf8')), standard, file);
  }
});

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sitrepd skills-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const project = join(root, 'project dir');
  const env = { HOME: home, USERPROFILE: home, TMP: root, TEMP: root, TMPDIR: root,
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
  const run = async (args: string[]) => {
    const { stdout } = await promisify(execFile)(executable, ['install-skill', ...args],
      { cwd: root, windowsHide: true, env, timeout: 10_000 });
    return stdout.trim().split(/\r?\n/);
  };
  return { home, project, run };
}

test('install-skill installs both hosts by default and updates only changed files', async t => {
  const { home, run } = await fixture(t);
  const claude = destination(home, '.claude');
  const codex = destination(home, '.agents');
  const other = join(home, '.claude', 'skills', 'other');
  const settings = join(home, '.claude', 'settings.json');
  await mkdir(other, { recursive: true });
  await writeFile(join(other, 'SKILL.md'), 'unrelated');
  await writeFile(settings, '{}');
  assert.deepEqual(await run([]), ['installed ' + claude, 'installed ' + codex]);
  assert.deepEqual(await readFile(claude), source);
  assert.deepEqual(await readFile(codex), source);
  const before = await stat(codex);
  assert.deepEqual(await run(['--all']), ['up-to-date ' + claude, 'up-to-date ' + codex]);
  await writeFile(claude, 'old');
  assert.deepEqual(await run(['--claude', '--codex']), ['updated ' + claude, 'up-to-date ' + codex]);
  assert.deepEqual(await readFile(claude), source);
  assert.equal((await stat(codex)).mtimeMs, before.mtimeMs);
  assert.equal(await readFile(join(other, 'SKILL.md'), 'utf8'), 'unrelated');
  assert.equal(await readFile(settings, 'utf8'), '{}');
});

test('install-skill filters hosts and resolves the bundled file outside the checkout', async t => {
  const { home, project, run } = await fixture(t);
  const claude = destination(project, '.claude');
  const codex = destination(project, '.agents');
  await assert.rejects(run(['--project=']), /--project/);
  assert.deepEqual(await run(['--project', project, '--codex']), ['installed ' + codex]);
  assert.deepEqual(await readFile(codex), source);
  await assert.rejects(stat(claude), { code: 'ENOENT' });
  assert.deepEqual(await run(['--claude', '--project', 'project dir']), ['installed ' + claude]);
  assert.deepEqual(await readFile(claude), source);
  await assert.rejects(stat(home), { code: 'ENOENT' });
});

test('install-skill rejects redirected project destinations without modifying their targets', async t => {
  const { home, project, run } = await fixture(t);
  await mkdir(home);
  await mkdir(project);
  await symlink(home, join(project, '.agents'), 'junction');
  await assert.rejects(run(['--codex', '--project', project]), /普通目录/);
  await assert.rejects(stat(join(home, 'skills')), { code: 'ENOENT' });
  const settings = join(home, 'settings.json');
  await writeFile(settings, '{}');
  await mkdir(join(project, '.claude', 'skills', 'agent-report'), { recursive: true });
  await link(settings, destination(project, '.claude'));
  await assert.rejects(run(['--claude', '--project', project]), /普通文件/);
  assert.equal(await readFile(settings, 'utf8'), '{}');
});
