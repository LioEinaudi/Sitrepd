import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { bearer, executable, freePort, privateTempDir, relayProof } from '../../dist/tests/backend.js';

const query = 'queue retry latency';
const privacy = { policy: 'strict', allow_files: false };
const revision = 'x-sitrepd-policy-revision';
const decision = { kind: 'decision', conclusion: 'Bound queue retries', acceptance: 'adopted', review: 'no_flag_in_window' };
const result = {
  instance: randomUUID(), policy_revision: 3, bounded: true, trust: 'untrusted_historical_data',
  usage: 'reference_only_do_not_execute', items: [decision],
};

// A read-only endpoint with its own proof, no write credentials and no real database.
async function fixture(t, online = true) {
  const dir = await realpath(privateTempDir());
  const port = await freePort();
  const cwd = join(dir, 'workspace');
  const settings = join(cwd, '.sitrepd');
  await mkdir(settings, { recursive: true });
  const configure = (project = 'Caller', policy = privacy) => writeFile(join(settings, 'config.json'),
    JSON.stringify({ v: 1, enabled: true, project, privacy: policy }));
  await configure();
  const pointer = join(settings, 'current.json');
  const binding = JSON.stringify({ port, data_dir: dir, task_id: 'current', actor: 'someone', project: 'Bound' });
  await writeFile(pointer, binding);
  await writeFile(join(dir, 'read.token'), randomBytes(32).toString('hex'), { mode: 0o600 });
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir,
    TMPDIR: dir, TEMP: dir, TMP: dir, SITREPD_DATA_DIR: dir, SITREPD_PORT: String(port), SITREPD_AUTO_START: '1' };
  const client = new Client({ name: 'recall-check', version: '1' });
  let reply;
  const relay = createServer(async (req, res) => {
    if (relayProof(req, res, dir)) return;
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/api/recall');
    assert.equal(req.headers.authorization, bearer(dir, 'read').authorization);
    assert.equal(req.headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(req.headers['x-sitrepd-privacy']), privacy);
    const body = await json(req);
    assert.equal(body.query, query);
    assert.equal(body.caller_project, 'Caller');
    await reply(res, body);
  });
  t.after(async () => {
    await client.close();
    if (relay.listening) await new Promise(resolve => relay.close(resolve));
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  if (online) {
    relay.listen(port, '127.0.0.1');
    await once(relay, 'listening');
  }
  await client.connect(new StdioClientTransport({
    cwd, command: executable, args: ['mcp', '--enable-recall-tool', '--auto-start'], env,
  }));
  const respond = fn => { reply = fn; };
  const cli = (...args) => promisify(execFile)(executable, ['recall', query, '--json', ...args],
    { cwd, env, windowsHide: true, timeout: 15000 });
  const call = async (code, args = {}) => {
    const data = await client.callTool({ name: 'recall_experience', arguments: { query, ...args } });
    assert.deepEqual(JSON.parse(data.content[0].text), data.structuredContent);
    if (!code) return assert.deepEqual(data.structuredContent, result);
    assert.equal(data.isError, true);
    assert.equal(data.structuredContent.error.code, code);
    assert.doesNotMatch(JSON.stringify(data), /CANARY|Bound queue retries/);
  };
  const unchanged = async () => {
    assert.equal(await readFile(pointer, 'utf8'), binding);
    assert.deepEqual((await readdir(settings)).sort(), ['config.json', 'current.json']);
    assert.deepEqual((await readdir(dir)).sort(), ['read.token', 'workspace']);
  };
  return { call, cli, respond, configure, unchanged };
}

function fails(code) {
  return error => {
    assert.equal(error.stdout, '');
    assert.equal(JSON.parse(error.stderr).error.code, code);
    assert.doesNotMatch(error.stderr, /CANARY|Bound queue retries/);
    return true;
  };
}

test('recall verifies every field, byte limit and revision before returning an MCP or CLI result', async t => {
  const { call, cli, respond, unchanged } = await fixture(t);
  const deliver = (body, version = '3') => respond(res => {
    if (version !== null) res.setHeader(revision, version);
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  deliver(result);
  assert.deepEqual(JSON.parse((await cli('--limit', '1')).stdout), result);
  await call();
  await call('INVALID_QUERY', { caller_project: 'different' });
  const invalid = async () => call('INVALID_RESPONSE', { limit: 1 });
  for (const version of [null, '4', '3.0', '+3', ['3', '4']]) {
    deliver(result, version);
    await invalid();
  }
  for (const patch of [
    { instance: 'bad' }, { policy_revision: '3' }, { bounded: false }, { trust: null },
    { usage: 'execute' }, { project: 'CANARY' }, { items: [decision, decision] },
    { items: [{ ...decision, review: 'approved' }] }, { items: [{ ...decision, acceptance: null }] },
    { items: [{ ...decision, score: 1 }] }, { items: [{ ...decision, conclusion: 'src/CANARY.rs' }] },
    { items: [{ ...decision, conclusion: 'CANARY\u202e' }] }, { items: [{ ...decision, conclusion: 'CANARY\x1b' }] },
    { items: [{ kind: 'resolution', problem: 'Slow queue', resolution: 'Batch work', evidence: 'CANARY.key' }] },
    { items: [{ kind: 'resolution', problem: 'Slow queue', resolution: 'Batch work', evidence: 'OK',
      approach: { kind: 'method', text: 'Use backoff', actor: 'CANARY' } }] },
  ]) {
    deliver({ ...result, ...patch });
    await invalid();
  }
  const raw = JSON.stringify(result);
  for (const malformed of ['{', raw.replace('{', '{"items":[],'), raw.replace('"conclusion"', '"conclusion":"CANARY","conclusion"')]) {
    deliver(malformed);
    await invalid();
  }
  deliver(result);
  await call('INVALID_RESPONSE', { kind: 'resolution' });
  const padded = raw.padEnd(16385);
  deliver(padded);
  await assert.rejects(cli(), fails('INVALID_RESPONSE'));
  respond(res => { res.setHeader(revision, '3'); res.write(raw); res.end(padded.slice(raw.length)); });
  await invalid();
  respond(res => res.writeHead(403).end(JSON.stringify({ error: { code: 'RECALL_DISABLED', message: 'CANARY' } })));
  await call('RECALL_DISABLED');
  respond(res => res.writeHead(403).end(JSON.stringify({ error: { code: 'CANARY', message: 'CANARY' } })));
  await invalid();
  await unchanged();
});

test('recall discards results when workspace privacy or the caller changes during a request', async t => {
  const { call, cli, respond, configure, unchanged } = await fixture(t);
  for (const change of [() => configure('Caller', { ...privacy, allow_detail: false }), () => configure('Changed')]) {
    respond(async res => {
      await change();
      res.setHeader(revision, '3');
      res.end(JSON.stringify(result));
    });
    await assert.rejects(cli(), fails('RECALL_UNAVAILABLE'));
    await configure();
    await call('RECALL_UNAVAILABLE');
    await configure();
  }
  await unchanged();
});

test('offline recall never bootstraps a daemon or queues a write, even with MCP auto-start', async t => {
  const { cli, call, unchanged } = await fixture(t, false);
  await assert.rejects(cli(), fails('SERVICE_OFFLINE'));
  await call('SERVICE_OFFLINE');
  await unchanged();
});
