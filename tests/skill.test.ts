import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { link, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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

test('install-skill recognizes unmanaged bundles across line endings and preserves user edits', async t => {
  const { home, run } = await fixture(t);
  const file = destination(home, '.agents');
  await mkdir(dirname(file), { recursive: true });
  const alternate = source.toString().replace(/\r?\n/g, source.includes('\r\n') ? '\n' : '\r\n');
  const edited = alternate + 'Local instruction';
  await writeFile(file, edited);
  await assert.rejects(run(['--codex']), /conflict/);
  assert.equal(await readFile(file, 'utf8'), edited);
  await writeFile(file, alternate);
  assert.deepEqual(await run(['--codex']), ['updated ' + file]);
  assert.deepEqual(await readFile(file), source);
  assert.deepEqual(await run(['--codex']), ['up-to-date ' + file]);
});

test('install-skill installs all three hosts by default and updates only changed files', async t => {
  const { home, run } = await fixture(t);
  const claude = destination(home, '.claude');
  const codex = destination(home, '.agents');
  const agy = destination(home, '.gemini/config');
  const other = join(home, '.claude', 'skills', 'other');
  const settings = join(home, '.claude', 'settings.json');
  await mkdir(other, { recursive: true });
  await writeFile(join(other, 'SKILL.md'), 'unrelated');
  await writeFile(settings, '{}');
  assert.deepEqual(await run([]), ['installed ' + claude, 'installed ' + codex, 'installed ' + agy]);
  assert.deepEqual(await readFile(claude), source);
  assert.deepEqual(await readFile(codex), source);
  assert.deepEqual(await readFile(agy), source);
  const before = await stat(codex);
  const agyBefore = await stat(agy);
  assert.deepEqual(await run(['--all']), ['up-to-date ' + claude, 'up-to-date ' + codex, 'up-to-date ' + agy]);
  assert.equal((await stat(agy)).mtimeMs, agyBefore.mtimeMs);
  await writeFile(claude, 'old');
  await assert.rejects(run(['--claude', '--codex']), /--force/);
  assert.equal(await readFile(claude, 'utf8'), 'old');
  assert.deepEqual(await run(['--claude', '--codex', '--force']), ['updated ' + claude, 'up-to-date ' + codex]);
  const state = join(home, '.local/share/sitrepd');
  const backups = join(state, 'skill-backups');
  const copies = (await readdir(backups, { recursive: true })).filter(path => path.endsWith('.bin'));
  const contents = await Promise.all(copies.map(path => readFile(join(backups, path), 'utf8')));
  assert.ok(contents.includes('old'));
  if (process.platform !== 'win32') {
    assert.equal((await stat(join(state, 'managed-skills.json'))).mode & 0o777, 0o600);
    assert.equal((await stat(join(backups, copies[contents.indexOf('old')]))).mode & 0o777, 0o600);
  }
  assert.deepEqual(await readFile(claude), source);
  assert.equal((await stat(codex)).mtimeMs, before.mtimeMs);
  assert.equal(await readFile(join(other, 'SKILL.md'), 'utf8'), 'unrelated');
  assert.equal(await readFile(settings, 'utf8'), '{}');
});

test('agy has its own global skill and shares one project install with Codex', async t => {
  const { home, project, run } = await fixture(t);
  const agy = destination(home, '.gemini/config');
  const shared = destination(project, '.agents');
  const claude = destination(project, '.claude');
  assert.deepEqual(await run(['--agy']), ['installed ' + agy]);
  assert.deepEqual(await readFile(agy), source);
  await assert.rejects(stat(join(home, '.agents')), { code: 'ENOENT' });
  await assert.rejects(stat(join(home, '.claude')), { code: 'ENOENT' });
  assert.deepEqual(await run(['--agy', '--project', project]), ['installed ' + shared]);
  const before = await stat(shared);
  assert.deepEqual(await run(['--codex', '--agy', '--project', project]), ['up-to-date ' + shared]);
  assert.deepEqual(await run(['--all', '--project', project]), ['installed ' + claude, 'up-to-date ' + shared]);
  assert.deepEqual(await readFile(shared), source);
  assert.equal((await stat(shared)).mtimeMs, before.mtimeMs);
  await assert.rejects(stat(join(project, '.gemini')), { code: 'ENOENT' });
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

test('install-skill rejects redirected destinations without modifying their targets', async t => {
  const { home, project, run } = await fixture(t);
  await mkdir(home);
  await mkdir(project);
  await symlink(home, join(project, '.agents'), 'junction');
  await assert.rejects(run(['--codex', '--project', project]), /普通目录/);
  await assert.rejects(run(['--agy', '--project', project]), /普通目录/);
  await assert.rejects(stat(join(home, 'skills')), { code: 'ENOENT' });
  const settings = join(home, 'settings.json');
  await writeFile(settings, '{}');
  await mkdir(join(project, '.claude', 'skills', 'agent-report'), { recursive: true });
  await link(settings, destination(project, '.claude'));
  await assert.rejects(run(['--claude', '--project', project]), /普通文件/);
  await mkdir(join(home, '.gemini/config/skills/agent-report'), { recursive: true });
  await link(settings, destination(home, '.gemini/config'));
  await assert.rejects(run(['--agy']), /普通文件/);
  assert.equal(await readFile(settings, 'utf8'), '{}');
});

for (const path of ['.gemini', '.gemini/config']) {
  test(`install-skill rejects a redirected global agy directory at ${path}`, async t => {
    const { home, project, run } = await fixture(t);
    await mkdir(project);
    const redirect = join(home, path);
    await mkdir(dirname(redirect), { recursive: true });
    await symlink(project, redirect, 'junction');
    await assert.rejects(run(['--agy']), /普通目录/);
    assert.deepEqual(await readdir(project), []);
  });
}
