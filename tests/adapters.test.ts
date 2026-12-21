import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { executable, freePort } from './backend.js';

async function fixture(t: TestContext) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'sitrepd adapters-')));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 4 }));
  const cwd = join(home, 'project');
  await mkdir(cwd);
  const port = await freePort();
  assert.notEqual(port, 4317);
  const env = { HOME: home, USERPROFILE: home, TMP: home, TEMP: home, TMPDIR: home,
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    SITREPD_PORT: String(port), SITREPD_DATA_DIR: join(home, 'data') };
  const cli = (...args: string[]) => promisify(execFile)(executable, args,
    { cwd, env, windowsHide: true, timeout: 10_000 });
  return { home, cwd, cli };
}

test('init --generic selects only AGENTS.md and shares it with Codex and agy', async t => {
  const { cwd, cli } = await fixture(t);
  const rules = join(cwd, 'AGENTS.md');
  const created = await cli('init', '--generic');
  assert.ok(created.stdout.includes('created ' + rules));
  assert.deepEqual((await readdir(cwd)).sort(), ['.sitrepd', 'AGENTS.md']);
  const repeat = await cli('init', '--generic', '--agy', '--agents');
  assert.equal(repeat.stdout.split(rules).length - 1, 1);
  assert.equal((await readFile(rules, 'utf8')).split('<!-- sitrepd:begin -->').length - 1, 1);
});

test('enable --generic --hooks falls back to instructions without installing hooks', async t => {
  const { cwd, cli } = await fixture(t);
  const preview = await cli('enable', '--generic', '--agents', '--agy', '--hooks', '--dry-run');
  assert.equal(preview.stdout.split(join(cwd, 'AGENTS.md')).length - 1, 1);
  assert.deepEqual(await readdir(cwd), []);
  const { stdout, stderr } = await cli('enable', '--generic', '--hooks');
  assert.match(stdout, /generic .*support hooks.*project instructions/i);
  assert.equal(stderr, '');
  assert.equal(stdout.split(join(cwd, 'AGENTS.md')).length - 1, 1);
  assert.deepEqual((await readdir(cwd)).sort(), ['.sitrepd', 'AGENTS.md']);
  assert.equal(JSON.parse(await readFile(join(cwd, '.sitrepd/config.json'), 'utf8')).enabled, true);
});

test('doctor reports adapter capabilities and preserves the legacy instruction and hook maps', async t => {
  const { cwd, cli } = await fixture(t);
  await cli('init', '--generic');
  const report = JSON.parse((await cli('doctor', '--json')).stdout);
  assert.deepEqual(report.instructions, { agents: 'current', claude: 'missing' });
  assert.deepEqual(report.hooks, { codex: 'missing', claude: 'missing', agy: 'missing' });
  const missing = { 'session-start': 'missing', resume: 'missing', compact: 'missing', stop: 'missing' };
  assert.deepEqual(report.hook_checkpoints, { codex: missing, claude: missing, agy: { 'session-start': 'missing' } });
  assert.deepEqual(Object.keys(report.adapters).sort(), ['agy', 'claude', 'codex', 'generic']);
  assert.deepEqual(report.adapters.generic, {
    instruction_file: 'AGENTS.md', skill_project_dir: '.agents', skill_global_dir: '.agents',
    mcp: { kind: 'manual_stdio' }, hooks_supported: false, hook_status: 'unsupported',
    session_id_supported: false, native_session: {
      can_locate: false, can_read_only_query: false, can_emit_resume_hint: false, query_mechanism: null,
    },
  });
  for (const host of ['codex', 'claude', 'agy']) {
    assert.equal(report.adapters[host].hooks_supported, true);
    assert.equal(report.adapters[host].hook_status, report.hooks[host]);
  }
  assert.deepEqual(report.adapters.codex.mcp,
    { kind: 'configured', scope: 'project', config_path: '.codex/config.toml', format: 'toml' });
  assert.deepEqual(report.adapters.claude.mcp,
    { kind: 'configured', scope: 'project', config_path: '.mcp.json', format: 'json' });
  assert.deepEqual(report.adapters.agy.mcp,
    { kind: 'configured', scope: 'global', config_path: '~/.gemini/config/mcp_config.json', format: 'json' });
  const mixed = await cli('enable', '--generic', '--agents', '--agy', '--hooks');
  assert.equal(mixed.stdout.split(join(cwd, 'AGENTS.md')).length - 1, 1);
  const updated = JSON.parse((await cli('doctor', '--json')).stdout);
  assert.deepEqual(updated.hooks, { codex: 'installed', claude: 'missing', agy: 'installed' });
  assert.equal(updated.adapters.codex.hook_status, 'installed');
  assert.equal(updated.adapters.generic.hook_status, 'unsupported');
});

test('install-skill --generic writes only the shared .agents skill in each scope', async t => {
  const { home, cwd, cli } = await fixture(t);
  const skill = '.agents/skills/agent-report/SKILL.md';
  const project = join(cwd, skill);
  const install = async (...flags: string[]) => (await cli('install-skill', '--generic', ...flags)).stdout.trim();
  assert.equal(await install('--project', cwd), 'installed ' + project);
  assert.deepEqual((await readdir(cwd)).sort(), ['.agents', '.sitrepd']);
  const source = new URL('../../skills/agent-report/SKILL.md', import.meta.url);
  assert.deepEqual(await readFile(project), await readFile(source));
  assert.equal(await install('--agy', '--codex', '--project', cwd), 'up-to-date ' + project);
  assert.equal(await install(), 'installed ' + join(home, skill));
});
