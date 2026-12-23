import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { executable, forward, freePort, privateTempDir, readToken, relayProof, startService, TestClient } from './backend.js';

const unavailable = { state: 'unavailable', count: null };
const irrelevant = { state: 'not_applicable', count: null };
const checked = (count: number) => ({ state: 'checked', count });

async function fixture(t: TestContext) {
  const home = await realpath(privateTempDir());
  const cwd = join(home, 'project');
  const dataDir = join(home, 'data');
  const service = await startService({ dataDir });
  const port = service.port;
  const client = new TestClient({ dataDir, port });
  t.after(async () => {
    await service.close();
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  });
  await mkdir(join(cwd, '.sitrepd'), { recursive: true });
  const config = join(cwd, '.sitrepd/config.json');
  const pointer = join(cwd, '.sitrepd/current.json');
  const task = 'orders';
  const bind = (id = task, endpoint = port) => writeFile(pointer,
    JSON.stringify({ task_id: id, actor: 'tester', data_dir: dataDir, port: endpoint }));
  const cli = async (cmd: string, endpoint = port, json = true) => {
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      HOME: home, USERPROFILE: home, TEMP: home, TMP: home, TMPDIR: home, SITREPD_TASK: task };
    const args = [cmd, '--port', String(endpoint), '--data-dir', dataDir, ...(json ? ['--json'] : [])];
    const { stdout, stderr } = await promisify(execFile)(executable, args, { cwd, env, windowsHide: true, timeout: 15000 });
    if (cmd === 'doctor' || json) assert.doesNotMatch(stdout + stderr, /CANARY|queue\.rs/);
    return stdout;
  };
  const doctor = async (endpoint = port) => JSON.parse(await cli('doctor', endpoint));
  let version = 0;
  const report = async (type: string, extra = {}) => {
    const receipt = await client.report({ v: 1, task_id: task, actor: 'tester', type,
      event_id: 'event-' + version, text: 'CANARY ' + type, base_version: version,
      ...(type === 'finish' ? { result: 'done', evidence: 'Checked' } : { next: 'Continue' }), ...extra });
    version = receipt.seq;
  };
  await report('start');
  return { cli, doctor, bind, report, config, pointer, dataDir, client };
}

test('doctor and JSON status only count reviews for a matching active binding', async t => {
  const { cli, doctor, bind, report, config, pointer, dataDir } = await fixture(t);
  assert.deepEqual((await doctor()).decision_review, irrelevant);
  await bind();
  assert.deepEqual((await doctor()).decision_review, checked(0));
  await report('decision', { files: ['src/queue.rs'], outcome: 'adopted' });
  await report('problem', { parent_id: 'event-1' });
  assert.deepEqual((await doctor()).decision_review, checked(1));
  assert.match(await cli('doctor', undefined, false), /待复核决策 1 条/);
  assert.deepEqual(JSON.parse(await cli('status')).decision_review, checked(1));
  await report('ask');
  assert.partialDeepStrictEqual(await doctor(), {
    decision_review: checked(1), reporting: { state: 'healthy', task_status: 'waiting' },
  });
  const settings = { v: 1, enabled: true, project: 'Orders' };
  await writeFile(config, JSON.stringify({ ...settings, privacy: { policy: 'strict', allow_files: false } }));
  assert.deepEqual((await doctor()).decision_review, checked(0));
  await writeFile(config, JSON.stringify({ ...settings, enabled: false }));
  assert.deepEqual((await doctor()).decision_review, irrelevant);
  await writeFile(config, JSON.stringify({ ...settings, privacy: null }));
  assert.deepEqual((await doctor()).decision_review, unavailable);
  await writeFile(config, '{');
  assert.deepEqual((await doctor()).decision_review, unavailable);
  await rm(config);
  await writeFile(pointer, '{');
  assert.deepEqual((await doctor()).decision_review, unavailable);
  await bind('orders', await freePort());
  assert.deepEqual((await doctor()).decision_review, unavailable);
  const token = readToken(dataDir, 'read');
  await bind('begin-' + token);
  const forged = await doctor();
  assert.deepEqual(forged.decision_review, unavailable);
  assert.ok(!JSON.stringify(forged).includes(token));
  const offline = await freePort();
  await bind('orders', offline);
  assert.deepEqual((await doctor(offline)).decision_review, unavailable);
  await bind();
  await report('answer', { ref: 'event-3' });
  await report('resolve', { ref: 'event-2', evidence: 'Verified' });
  await report('finish');
  assert.deepEqual((await doctor()).decision_review, irrelevant);
});

test('optional review failures leave doctor reporting intact and never expose response prose', async t => {
  const { cli, doctor, bind, client, dataDir } = await fixture(t);
  const port = await freePort();
  const revision = 'x-sitrepd-policy-revision';
  let fault = '';
  let requests = 0;
  const relay = createServer(async (req, res) => {
    if (relayProof(req, res, dataDir)) return;
    const review = req.url?.startsWith('/api/decision-reviews/');
    if (review) {
      requests++;
      if (fault === 'delay') return;
      if (fault === 'old') return res.writeHead(404).end('{}');
    }
    const response = await forward(req, client);
    const data = await response.json();
    if (req.url === '/api/health/full') data.port = port;
    if (review && fault === 'revision') data.policy_revision++;
    if (review && fault === 'malformed') data.items.push({ reason: 'CANARY' });
    const policy = review ? data.policy_revision : response.headers.get(revision);
    if (policy != null && fault !== 'no-header') res.setHeader(revision, String(policy));
    const padding = review && fault === 'oversized' ? ' '.repeat(16384) : '';
    res.writeHead(response.status, { 'content-type': 'application/json' }).end(JSON.stringify(data) + padding);
  }).listen(port, '127.0.0.1');
  await once(relay, 'listening');
  t.after(() => new Promise<void>(resolve => relay.close(() => resolve())));
  assert.deepEqual((await doctor(port)).decision_review, irrelevant);
  await bind('orders', port);
  await cli('status', port, false);
  fault = 'no-header';
  assert.deepEqual((await doctor(port)).decision_review, unavailable);
  assert.equal(requests, 0);
  fault = '';
  assert.deepEqual((await doctor(port)).decision_review, checked(0));
  for (fault of ['old', 'revision', 'malformed', 'oversized', 'delay']) {
    const result = await doctor(port);
    assert.deepEqual(result.decision_review, unavailable, fault);
    assert.equal(result.reporting.state, 'healthy', fault);
  }
  assert.equal(requests, 6);
});
