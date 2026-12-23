import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import {
  TestClient, bearer, executable, freePort, getHealth, readToken, scopes, startService, stopDaemon,
  type ServiceOptions,
} from './backend.js';

const start = {
  v: 1, task_id: 'privacy', event_id: 'first', base_version: 0, actor: 'tester',
  type: 'start', project: 'Local', text: 'Test privacy', next: 'Inspect the receipt',
};
const update = { v: 1, task_id: 'privacy', event_id: 'second', base_version: 1,
  actor: 'tester', type: 'progress', text: 'Checked', next: 'Review' };
const finish = { v: 1, task_id: 'privacy', event_id: 'last', base_version: 1,
  actor: 'tester', type: 'finish', text: 'Complete', result: 'done', evidence: 'OK' };

async function fixture(t: TestContext, privacy?: ServiceOptions['privacy']) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sitrepd-privacy-')));
  const dataDir = join(root, 'data');
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  let service = await startService({ dataDir, privacy });
  const { port } = service;
  const client = new TestClient({ dataDir, port });
  t.after(async () => {
    await service.close();
    await rm(root, { recursive: true, maxRetries: 4 });
  });
  async function restart() {
    await service.close();
    service = await startService({ dataDir, port });
  }
  const env = { HOME: root, USERPROFILE: root, TEMP: root, TMP: root, TMPDIR: root,
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
  const cli = (...args: string[]) => promisify(execFile)(executable,
    [...args, '--workspace', workspace, '--data-dir', dataDir, '--port', String(port)],
    { cwd: root, env, windowsHide: true, timeout: 15000 });

  async function reject(event: object, code: string, hint?: string, secret?: string) {
    const response = await fetch(client.url + 'api/events', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { ...bearer(dataDir, 'report'), 'content-type': 'application/json',
        ...(hint && { 'x-sitrepd-privacy': hint }) },
      body: JSON.stringify(event),
    });
    const content = await response.text();
    if (secret) {
      const output = [content, ...response.headers.values(), service.stderr()].join('\n');
      assert.ok(!output.includes(secret), 'Sensitive input appeared in an error or log');
    }
    assert.equal(response.status, code === 'EVENT_ID_CONFLICT' ? 409 : 400);
    assert.equal(JSON.parse(content).error.code, code);
  }
  return { dataDir, workspace, client, cli, reject, restart };
}

test('minimal still blocks credentials before validation and checks every decoded event field', async t => {
  const { dataDir, client, reject, restart } = await fixture(t, 'minimal');
  const legacy = randomBytes(32).toString('hex');
  await writeFile(join(dataDir, 'write.token'), legacy, { mode: 0o600 });
  await reject({ ...start, detail: legacy }, 'SECRET_DETECTED', undefined, legacy);
  await restart();
  for (const token of [legacy, ...scopes.map(scope => readToken(dataDir, scope))]) {
    await reject({ invalid: [token] }, 'SECRET_DETECTED', undefined, token);
    await reject({ ...start, files: ['src/' + token] }, 'SECRET_DETECTED', undefined, token);
  }
  const vendor = 'ghp_' + 'Z'.repeat(36);
  for (const field of ['task_id', 'event_id', 'actor', 'session', 'subtopic', 'project',
    'text', 'detail', 'next', 'parent_task', 'files']) {
    await reject({ ...start, [field]: field === 'files' ? ['a', vendor] : vendor },
      'SECRET_DETECTED', undefined, vendor);
  }
  for (const field of ['parent_id', 'subagent', 'ref', 'evidence']) {
    await reject({ ...update, type: 'resolve', ref: 'missing', evidence: 'proof', [field]: vendor },
      'SECRET_DETECTED', undefined, vendor);
  }
  assert.equal((await client.list()).length, 0);
  assert.equal((await client.report({ ...start, files: ['/home/user/.env'] })).seq, 1);
});

test('provider shapes, keys, authorization, JWTs, URLs and secret assignments leave no trace', async t => {
  const { client, reject } = await fixture(t);
  const marker = (n: number) => 'Q'.repeat(n);
  for (const [prefix, length] of [
    ['ghr_', 36], ['github_pat_', 82], ['sk-proj-', 20], ['sk-ant-', 20], ['sk-', 48],
    ['AKIA', 16], ['ASIA', 16], ['AIza', 35], ['xoxb-', 24], ['rk_live_', 24], ['sk_live_', 24],
    ['glpat-', 20], ['hf_', 34], ['npm_', 36], ['pypi-AgEIcHlwaS5vcmc', 50],
    ['AuThorization : bearer ', 16], ['Authorization: BASIC ', 8], ['Bearer ', 24],
    ['client_secret = "', 12], ['PASSWORD: ', 12], ["db_password='", 12],
  ] as const) {
    await reject({ ...start, text: 'See ' + prefix + marker(length) }, 'SECRET_DETECTED', undefined, marker(8));
  }
  for (const text of [
    '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----\n' + marker(16),
    ['eyJ', 'eyJ', ''].map(part => part + marker(10)).join('.'),
    ...['postgres', 'postgresql', 'mysql', 'mongodb+srv', 'rediss', 'amqps', 'https'].map(
      scheme => scheme + '://test:' + marker(12) + '@localhost'),
    ['api_key', 'your_placeholder'].join('=') + ' access_token=' + marker(16),
  ]) {
    await reject({ ...start, detail: text }, 'SECRET_DETECTED', undefined, marker(8));
  }
  assert.equal((await client.list()).length, 0);
  assert.equal((await client.report({ ...start, text: 'npm_config_registry hf_hub_download ' + 'a'.repeat(40),
    detail: [['password', '<replace-this>'], ['API_SECRET', 'REDACTED_value'],
      ['api_key', 'example_value'], ['private_key', 'dummy_example']].map(pair => pair.join('=')).join(' ') })).seq, 1);
});

test('path checks use both OS syntaxes, with stricter prose checks and no web-route false positive', async t => {
  const { client, reject } = await fixture(t);
  assert.equal((await getHealth(client.endpoint))?.privacy_policy, 'standard');
  for (const path of ['.env.local', 'dir/.SSH/config', '.aws\\config', 'sub/id_rsa.pub',
    'keys/server.PEM', 'tls.key', 'app/credentials.json', 'read.token', '~', '~/src/app', '/opt/src',
    'C:\\Users\\a\\notes', 'D:/data', '\\\\host\\share', '../escape', 'src/..\\../escape']) {
    await reject({ ...start, files: [path] }, 'PRIVACY_BLOCKED', 'minimal');
  }
  for (const path of ['/Users/demo/notes', '/home/a', '/etc/passwd', '~/src', 'D:\\work\\a',
    '\\\\host\\share\\notes', '/unusual-root/readme.md']) {
    for (const field of ['text', 'detail', 'next', 'evidence']) {
      await reject({ ...(field === 'evidence' ? finish : start), [field]: 'See ' + path },
        'PRIVACY_BLOCKED', 'strict');
    }
  }
  assert.equal((await client.report({ ...start, text: 'Moved /tmp/input', files: ['lib/../src/a.ts'] })).seq, 1);
  await reject({ ...update, detail: 'too much' }, 'PRIVACY_BLOCKED',
    JSON.stringify({ policy: 'minimal', detail_max: 2 }));
});

test('authoritative project rules survive restarts, preserve retries and bind to the stored project', async t => {
  const { dataDir, workspace, client, reject, restart, cli } = await fixture(t, 'minimal');
  const first = { ...start, files: ['.env.local'] };
  assert.equal((await client.report(first)).seq, 1);
  await cli('enable', '--project', 'Local', '--privacy', 'strict', '--agents');
  assert.equal((await client.report(first)).duplicate, true);
  await reject({ ...first, text: 'changed' }, 'EVENT_ID_CONFLICT');
  await reject({ ...update, files: ['.env'] }, 'PRIVACY_BLOCKED', 'minimal');
  await reject({ ...update, next: 'See /tmp/version' }, 'PRIVACY_BLOCKED', 'minimal');
  const config = join(workspace, '.sitrepd/config.json');
  const settings = JSON.parse(await readFile(config, 'utf8'));
  assert.equal(settings.privacy.policy, 'strict');
  const apply = async () => {
    await writeFile(config, JSON.stringify(settings));
    await cli('privacy', 'apply');
  };
  Object.assign(settings.privacy, { allow_files: false, detail_max: 3, evidence_max: 2, retention_days: 7 });
  await apply();
  await restart();
  const registry = join(dataDir, 'privacy.json');
  if (process.platform !== 'win32') assert.equal((await stat(registry)).mode & 0o777, 0o600);
  assert.equal(JSON.parse(await readFile(registry, 'utf8')).projects.Local.retention_days, 7);
  const doctor = JSON.parse((await cli('doctor', '--json')).stdout);
  assert.equal(doctor.security.privacy.projects.Local.retention_days, 7);
  assert.equal((await getHealth(client.endpoint))?.privacy_policy, 'minimal');
  assert.equal((await client.report(first)).duplicate, true);
  await reject({ ...update, files: ['src/test.ts'] }, 'PRIVACY_BLOCKED',
    JSON.stringify({ policy: 'minimal', allow_files: true }));
  await reject({ ...update, detail: '1234' }, 'PRIVACY_BLOCKED',
    JSON.stringify({ policy: 'minimal', detail_max: 200 }));
  await reject({ ...finish, evidence: '123' }, 'PRIVACY_BLOCKED');
  settings.privacy.allow_detail = false;
  await apply();
  await reject({ ...update, detail: 'x' }, 'PRIVACY_BLOCKED');
  assert.equal((await client.report({ ...update, text: 'Open /help/account/reset' })).seq, 2);
  const task = await client.get(start.task_id);
  assert.deepEqual(task.events.map(e => e.seq), [1, 2]);
  assert.deepEqual(task.events[0].files, first.files);
  assert.equal((await client.report({ ...first, task_id: 'other', project: 'Elsewhere' })).seq, 1);
});

test('offline enable saves preferences, managed service flags override environment and persist', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sitrepd-floor-')));
  const dataDir = join(root, 'data');
  const port = await freePort();
  const client = new TestClient({ dataDir, port });
  const flags = ['--port', String(port), '--data-dir', dataDir];
  const env = { HOME: root, USERPROFILE: root, TEMP: root, TMP: root, TMPDIR: root,
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
  const run = (args: string[], policy?: string) => promisify(execFile)(executable,
    [...args, ...flags], { cwd: root, windowsHide: true, timeout: 30000,
      env: { ...env, SITREPD_PRIVACY: policy } });
  t.after(async () => {
    if (existsSync(join(dataDir, 'daemon.json'))) await stopDaemon(client.endpoint);
    await rm(root, { recursive: true, maxRetries: 4 });
  });
  const enabled = await run(['enable', '--privacy', 'minimal', '--agents']);
  assert.match(enabled.stderr, /sitrepd privacy apply/);
  assert.equal(existsSync(dataDir), false);
  const config = JSON.parse(await readFile(join(root, '.sitrepd/config.json'), 'utf8'));
  assert.match(config.project, /^workspace-[0-9a-f]{16}$/);
  await run(['up', '--privacy', 'standard', '--no-open'], 'minimal');
  assert.equal((await getHealth(client.endpoint))?.privacy_policy, 'standard');
  await run(['privacy', 'apply']);
  await assert.rejects(client.report({ ...start, project: config.project, files: ['.env'] }),
    { status: 400, code: 'PRIVACY_BLOCKED' });
  await run(['restart', '--no-open'], 'strict');
  assert.equal((await getHealth(client.endpoint))?.privacy_policy, 'strict');
  await run(['restart', '--no-open']);
  await assert.rejects(client.report({ ...start, project: config.project, text: 'See /tmp/example' }),
    { status: 400, code: 'PRIVACY_BLOCKED' });
  await run(['restart', '--privacy', 'minimal', '--no-open']);
  assert.equal((await client.report({ ...start, project: config.project, files: ['.env'] })).seq, 1);
});

test('new starts use workspace privacy ahead of previous bindings and retries keep the original project', async t => {
  const { cli, client, workspace, reject } = await fixture(t);
  const open = (id: string, ...args: string[]) => cli('start', id, '--task', id,
    '--event-id', 'open', '--next', 'review', ...args);
  await open('older', '--project', 'legacy');
  await cli('enable', '--agents', '--privacy', 'strict');
  const config = JSON.parse(await readFile(join(workspace, '.sitrepd/config.json'), 'utf8'));
  await open('newer');
  assert.equal((await client.get('newer')).project, config.project);
  await reject({ ...update, task_id: 'newer', text: 'Review /tmp/private' }, 'PRIVACY_BLOCKED');
  await open('older');
  assert.equal((await client.get('older')).project, 'legacy');
});

test('enable transfers existing project restrictions to a new project and endpoint', async t => {
  const { cli, reject, workspace } = await fixture(t);
  await cli('enable', '--agents', '--project', 'alpha', '--privacy', 'strict');
  await cli('enable', '--agents', '--project', 'beta');
  const event = { ...start, project: 'beta', next: 'Check /home/test' };
  await reject(event, 'PRIVACY_BLOCKED');
  const other = await fixture(t);
  await promisify(execFile)(executable, ['enable', '--agents', '--workspace', workspace,
    '--port', String(other.client.endpoint.port), '--data-dir', other.dataDir],
    { cwd: workspace, windowsHide: true, timeout: 15000 });
  await other.reject(event, 'PRIVACY_BLOCKED');
});

test('follow-ups cannot inherit a stale project to bypass workspace privacy', async t => {
  const { cli, client, reject } = await fixture(t);
  await cli('start', 'previous', '--task', 'before', '--project', 'old', '--next', 'Verify');
  await cli('finish', 'Done', '--evidence', 'OK');
  await cli('enable', '--agents', '--project', 'current', '--privacy', 'strict');
  const begin = async (intent: string) => JSON.parse((await cli('begin', 'Follow up', '--intent', intent,
    '--actor', 'tester', '--next', 'Review', '--json')).stdout);
  // The v1 parent link requires both named projects to match.
  const blocked = await begin('follow-up');
  assert.equal(blocked.action, 'error');
  assert.match(blocked.diagnostic, /INVALID_PARENT_TASK/);
  assert.equal((await client.list()).length, 1);
  const { task_id } = await begin('new');
  assert.equal((await client.get(task_id)).project, 'current');
  await reject({ ...update, task_id, text: 'Review /tmp/example' }, 'PRIVACY_BLOCKED');
});

test('incomplete hand-edited privacy preferences fail closed and enable can repair them', async t => {
  const { cli, workspace, dataDir, client } = await fixture(t);
  await cli('enable', '--agents');
  const file = join(workspace, '.sitrepd/config.json');
  const config = JSON.parse(await readFile(file, 'utf8'));
  config.privacy = { policy: 'strict' };
  await writeFile(file, JSON.stringify(config));
  const registry = () => readFile(join(dataDir, 'privacy.json'), 'utf8');
  const before = await registry();
  await assert.rejects(cli('privacy', 'apply'), /Project privacy needs a project/);
  await assert.rejects(cli('start', 'test', '--next', 'check'), /Project privacy needs a project/);
  assert.equal((await client.list()).length, 0);
  assert.equal(await registry(), before);
  assert.equal(JSON.parse((await cli('doctor', '--json')).stdout).config.state, 'invalid');
  await cli('enable', '--agents', '--privacy', 'strict');
  const updated = JSON.parse(await readFile(file, 'utf8'));
  assert.match(updated.project, /^workspace-[0-9a-f]{16}$/);
  assert.equal(JSON.parse(await registry()).projects[updated.project].policy, 'strict');
});

test('workspace policy sync cannot grant access to recall', async t => {
  const { dataDir, workspace, client, cli } = await fixture(t);
  await cli('enable', '--agents', '--project', 'Local', '--privacy', 'standard');
  const file = join(workspace, '.sitrepd/config.json');
  const config = JSON.parse(await readFile(file, 'utf8'));
  const registry = () => readFile(join(dataDir, 'privacy.json'), 'utf8');
  const before = await registry();
  for (const extra of [{ allow_cross_project_recall: true }, { recall: true }, { file_signals: true }]) {
    const privacy = { ...config.privacy, ...extra };
    await writeFile(file, JSON.stringify({ ...config, privacy }));
    await assert.rejects(cli('privacy', 'apply'));
    await assert.rejects(cli('recall', 'retry queue'));
    await assert.rejects(cli('recall', 'retry queue', '--json'), (error: Error & { stderr: string }) => {
      assert.equal(JSON.parse(error.stderr).error.code, 'INVALID_CONFIG');
      return true;
    });
    const response = await fetch(client.url + 'api/privacy/policy', {
      method: 'POST', headers: { ...bearer(dataDir, 'admin'), 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'Local', privacy }),
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, 'INVALID_POLICY');
    assert.equal(await registry(), before);
  }
  assert.equal(JSON.parse(before).recall, undefined);
});

test('invalid privacy flags or environment fail before creating a data directory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sitrepd-invalid-floor-'));
  t.after(() => rm(root, { recursive: true, maxRetries: 4 }));
  const dataDir = join(root, 'data');
  const port = await freePort();
  for (const flags of [[], ['--privacy', 'invalid']]) {
    await assert.rejects(promisify(execFile)(executable,
      ['serve', '--port', String(port), '--data-dir', dataDir, ...flags],
      { cwd: root, windowsHide: true, timeout: 5000, env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root,
        SITREPD_PRIVACY: flags.length ? 'standard' : 'invalid',
      } }), { code: 1 });
    assert.ok(!existsSync(dataDir));
  }
});
