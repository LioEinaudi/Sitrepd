import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { executable, privateTempDir, relayProof } from '../../dist/tests/backend.js';

const run = promisify(execFile);
const timestamp = '2026-01-01T00:00:00.000Z';

// A read-only authenticated fixture with no databases, write credentials or
// session resources. Any other request (including a session proof) fails.
async function fixture(t, afterRead = () => {}) {
  const data = await realpath(privateTempDir());
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sitrepd export-')));
  const key = randomBytes(32).toString('hex');
  await writeFile(join(data, 'read.token'), key, { mode: 0o600 });
  const demo = await readFile(new URL('../../demo/project-en.ndjson', import.meta.url), 'utf8');
  const events = demo.trim().split('\n').map(line => JSON.parse(line))
    .filter(e => e.task_id === 'docs-move')
    .map((e, i) => ({ ...e, seq: i + 1, received_at: timestamp }));
  const health = {
    auth_v: 2, ok: true, pid: process.pid, data_dir: data, started_at: timestamp, instance: randomUUID(),
    privacy_policy: 'minimal', privacy: { floor: 'minimal', projects: {} },
  };
  const requests = [];
  const server = createServer((req, res) => {
    assert.equal(req.method, 'GET');
    if (req.url.startsWith('/api/auth/proof?')) {
      assert.match(req.url, /^\/api\/auth\/proof\?scope=read&nonce=/);
      assert.ok(relayProof(req, res, data));
      return;
    }
    assert.ok(req.headers.authorization === 'Bearer ' + key);
    relayProof(req, res, data);
    requests.push(req.url);
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/health/full') return res.end(JSON.stringify(health));
    assert.equal(req.url, '/api/tasks/docs-move');
    res.end(JSON.stringify({
      task_id: 'docs-move', version: events.length, actor: 'lead', project: events[0].project,
      goal: events[0].text, started_at: timestamp, updated_at: timestamp, status: 'done', next: null,
      events, last_event: events.at(-1), pending_ask: null, open_problems: [],
      native_session_id: 'MUST_STAY_LOCAL',
    }));
    afterRead(health);
  }).listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
    await rm(data, { recursive: true, force: true, maxRetries: 3 });
  });
  await once(server, 'listening');
  health.port = server.address().port;
  assert.notEqual(health.port, 4317);
  const env = {
    HOME: root, USERPROFILE: root, TEMP: root, TMP: root, TMPDIR: root, PATH: root,
    SystemRoot: process.env.SystemRoot, SITREPD_PORT: String(health.port), SITREPD_DATA_DIR: data,
    SITREPD_TASK: 'docs-move',
  };
  const cli = async args => {
    const { stdout, stderr } = await run(executable, ['export', ...args],
      { cwd: root, env, windowsHide: true, timeout: 15_000 });
    assert.equal(stderr, '');
    return stdout;
  };
  const reject = async (args, code, forbidden = []) => {
    await assert.rejects(cli(args), error => {
      assert.equal(error.code, 1);
      assert.equal(error.stdout, '');
      assert.match(error.stderr, code);
      for (const value of [root, data, key, ...forbidden]) assert.ok(!error.stderr.includes(value));
      return true;
    });
  };
  return { root, data, env, cli, reject, requests, events, health };
}

test('local export previews the exact selected artifact with and without session tracing', async t => {
  const { root, data, env, cli, requests, events, health } = await fixture(t);
  events[6].session = 'legacy-private';
  events[6].text += ' ✅🧭';
  const args = ['--nodes', '7,10', '--nodes=@e10,11-12', '--subtree', '@e11', '--subtree=12',
    '--with-context', '--out', 'review.json'];
  const preview = JSON.parse(await cli([...args, '--preview']));
  assert.deepEqual(preview.selected, [7, 10, 11, 12]);
  assert.deepEqual(preview.context, [1, 3, 6, 8, 9]);
  assert.equal(preview.version, 15);
  assert.deepEqual(preview.reasons['3'], ['ref', 'ancestor']);
  assert.equal(preview.selected_count, 4);
  assert.equal(preview.context_count, 5);
  assert.equal(preview.privacy, 'strict');
  assert.equal(preview.output, 'validated');
  assert.equal(preview.invocation, null);
  assert.deepEqual(await readdir(root), []);
  health.session_trace = { enabled: true, allow_read_query: true };
  env.SITREPD_SESSION_TRACE = env.SITREPD_ALLOW_SESSION_QUERY = '1';
  assert.deepEqual(JSON.parse(await cli([...args, '--dry-run'])), preview);
  assert.deepEqual(await readdir(root), []);
  const receipt = await cli(args);
  const raw = await readFile(join(root, 'review.json'), 'utf8');
  const bytes = Buffer.byteLength(raw);
  assert.deepEqual(preview.estimate, { bytes, utf16_units: raw.length, approx_tokens: Math.ceil(bytes / 4) });
  const doc = JSON.parse(raw);
  assert.equal(doc.schema, 'sitrepd.export.v1');
  assert.equal(doc.trust, 'untrusted_historical_data');
  assert.equal(doc.actor_trust, 'self_declared');
  assert.deepEqual(doc.selection, { selected: 4, context: 5 });
  assert.deepEqual(doc.nodes.map(n => n.seq), [1, 3, 6, 7, 8, 9, 10, 11, 12]);
  assert.deepEqual(doc.nodes[1].reasons, ['ref', 'ancestor']);
  assert.equal(doc.nodes[0].text, events[0].text);
  assert.equal(doc.nodes[0].detail, undefined);
  assert.equal(doc.nodes[3].parent_id, 'e06');
  assert.equal(doc.nodes[3].ref, 'e03');
  assert.equal(doc.nodes[3].role, 'selected');
  assert.doesNotMatch(raw + receipt + JSON.stringify(preview), /legacy-private|MUST_STAY_LOCAL|received_at|base_version/);
  assert.equal(requests.filter(path => path === '/api/tasks/docs-move').length, 3);
  assert.deepEqual(await readdir(data), ['read.token']);
  if (process.platform !== 'win32') assert.equal((await stat(join(root, 'review.json'))).mode & 0o777, 0o600);
});

test('explicit task, environment, matching pointer and consecutive legacy segments', async t => {
  const { root, data, env, cli, reject, requests, events, health } = await fixture(t);
  const preview = ['--preview', '--nodes=7'];
  delete env.SITREPD_TASK;
  await reject(preview, /TASK_REQUIRED/);
  assert.deepEqual(requests, []);
  await mkdir(join(root, '.sitrepd'));
  const path = join(root, '.sitrepd/current.json');
  const pointer = { task_id: 'docs-move', actor: 'lead', port: health.port, data_dir: data };
  await writeFile(path, JSON.stringify(pointer));
  assert.equal(JSON.parse(await cli(preview)).output, 'omitted');
  await reject([...preview, '--data-dir', root], /TASK_REQUIRED/);
  await writeFile(path, JSON.stringify({ ...pointer, task_id: 'ignored' }));
  env.SITREPD_TASK = 'docs-move';
  assert.deepEqual(JSON.parse(await cli(preview)).context, []);
  env.SITREPD_TASK = 'ignored';
  const pin = ['--task=docs-move'];
  await cli([...pin, '--nodes=7', '--out=one.json']);
  const { nodes } = JSON.parse(await readFile(join(root, 'one.json'), 'utf8'));
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].parent_id, undefined);
  assert.equal(nodes[0].ref, undefined);
  for (const extra of [['--out=a.json', '--out=b.json'], ['--force', '--force'], ['--no-context', '--with-context']]) {
    await reject([...pin, ...preview, ...extra], /EXPORT_/);
  }
  await reject([...pin, '--preview'], /EXPORT_INVALID_SELECTION/);
  await reject([...pin, '--nodes=1'], /EXPORT_/);
  delete events[0].subtopic;
  events[0].session = 'A';
  events[1].subtopic = 'B';
  events[2].subtopic = 'A';
  events[9].parent_id = 'e03';
  await reject([...pin, '--preview', '--stage=A'], /AMBIGUOUS_STAGE.*1.*3/);
  assert.deepEqual(JSON.parse(await cli([...pin, '--preview', '--subtopic=B', '--segment=3'])).selected,
    [2, 3, 4, 5, 6, 7, 10]);
});

test('historical Minimal data, malformed policy and tighter restrictions fail closed', async t => {
  const { root, events, health, reject, cli } = await fixture(t);
  const args = ['--nodes=7', '--out=review.json', '--force'];
  const destination = join(root, 'review.json');
  await writeFile(destination, 'original');
  const original = events[6].evidence;
  for (const value of ['fA'.repeat(32), 'password=' + 'private'.repeat(4), '/home/private/document',
    'read.token', 'report.token', 'admin.token', 'session.token', 'write.token', 'session-links.sqlite-wal']) {
    events[6].evidence = value;
    await reject(args, /EXPORT_PRIVACY_BLOCKED/, [value]);
  }
  events[6].evidence = original;
  events[2].files = ['session-links.sqlite-shm'];
  await cli([...args, '--preview']);
  await reject([...args, '--with-context'], /EXPORT_PRIVACY_BLOCKED/);
  const policy = health.privacy;
  for (const invalid of [undefined, { floor: 'minimal' }, { ...policy, floor: 'strict' }]) {
    health.privacy = invalid;
    await reject(args, /EXPORT_PRIVACY_BLOCKED/);
  }
  health.privacy = policy;
  policy.projects[events[0].project] = { policy: 'minimal', allow_files: false };
  await reject(args, /EXPORT_PRIVACY_BLOCKED/);
  policy.projects = {};
  await mkdir(join(root, '.sitrepd'));
  await writeFile(join(root, '.sitrepd/config.json'), JSON.stringify({
    v: 1, enabled: true, project: 'local', privacy: { policy: 'minimal', evidence_max: 1 },
  }));
  events[6].evidence = '🧭';
  await reject(args, /EXPORT_PRIVACY_BLOCKED/);
  for (const privacy of [null, { policy: 'minimal', allow_files: null }]) {
    await writeFile(join(root, '.sitrepd/config.json'), JSON.stringify({
      v: 1, enabled: true, project: 'local', privacy,
    }));
    await reject(args, /EXPORT_PRIVACY_BLOCKED/);
  }
  assert.equal(await readFile(destination, 'utf8'), 'original');
});

test('oversized local data and service replacement never publish a partial artifact', async t => {
  let replace = false;
  const { root, events, reject } = await fixture(t, health => {
    if (replace) health.instance = randomUUID();
  });
  events.splice(2);
  for (let seq = 3; seq <= 70; seq++) {
    events.push({ ...events[1], seq, base_version: seq - 1, event_id: String(seq),
      parent_id: events.at(-1).event_id, detail: 'z'.repeat(4000) });
  }
  await reject(['--nodes=1-70', '--out=large.json'], /EXPORT_TOO_LARGE/);
  await reject(['--nodes=69', '--with-context', '--preview'], /EXPORT_TOO_LARGE/);
  replace = true;
  await reject(['--nodes=2', '--out=stale.json'], /EXPORT_STALE_PLAN/);
  assert.deepEqual(await readdir(root), []);
});

test('Markdown is inert and force only replaces ordinary single-link destinations', async t => {
  const { root, data, events, cli, reject } = await fixture(t);
  events[6].evidence = 'safe\n```\n<script>alert(1)</script>\x1b[2J\u202e [x](foo) $(touch unsafe)';
  const args = ['--nodes=7', '--format=md'];
  const destination = join(root, 'one.md');
  await writeFile(destination, 'original');
  await reject([...args, '--out=one.md'], /EXPORT_OUTPUT_CONFLICT/);
  await cli([...args, '--out=one.md', '--force']);
  const raw = await readFile(destination, 'utf8');
  assert.match(raw, /safe/);
  assert.doesNotMatch(raw, /<script>|```|\x1b|\u202e|\[x\]\(foo\)|\$\(/);
  await link(destination, join(root, 'alias.md'));
  await mkdir(join(root, 'real'));
  await symlink(join(root, 'real'), join(root, 'via'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const out of ['one.md', 'via/file.md', 'real/../two.md', 'AGENTS.md', 'missing/out.md', 'wrong.html',
    'read.token.md', join(data, 'report.md')]) {
    await reject([...args, '--out', out, '--force'], /EXPORT_/);
  }
  assert.equal(await readFile(destination, 'utf8'), raw);
  assert.deepEqual(await readdir(join(root, 'real')), []);
  assert.deepEqual(await readdir(data), ['read.token']);
});
