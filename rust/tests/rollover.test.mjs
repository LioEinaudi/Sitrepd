import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  bearer, executable, forward, freePort, getHealth, launch, readToken, relayProof, startService, TestClient,
} from '../../dist/tests/backend.js';

const run = promisify(execFile);
const source = 'task-a';
const target = 'ro-9130312e0cf91ffcc313ee952dc37ef9';
const finish = 'ro-fin-0c79974404b4ecfa3e529d7b01b98ef1';
const start = 'ro-st-c7897223115164a8921cf5d91a10c4f7';
const proposal = {
  task_id: source, request_id: 'req-1', base_version: 1, actor: 'lead',
  summary: 'Export ready', evidence: 'Round trip passed', goal: 'Import', next: 'Check encodings',
};
const raw = { v: 1, ...proposal };
const open = (task_id, project = 'App') => ({
  v: 1, task_id, project, event_id: 'seed', base_version: 0, actor: 'lead',
  type: 'start', text: 'Export', next: 'Verify', subtopic: 'Testing',
});

async function adapter(opts, endpoint, flags = ['--enable-rollover-tool'], extra = {}) {
  const client = new Client({ name: 'rollover-tests', version: '1' });
  await client.connect(new StdioClientTransport({
    command: executable, args: ['mcp', ...flags, ...endpoint], cwd: opts.cwd, env: { ...opts.env, ...extra },
  }));
  return {
    client,
    async call(args, code, name = 'rollover_task') {
      const result = await client.callTool({ name, arguments: args });
      const data = result.structuredContent;
      if (code) assert.equal(data.error?.code, code, JSON.stringify(data));
      assert.equal(result.isError, !!code, JSON.stringify(data));
      return data;
    },
  };
}

function post(port, dataDir, body, { route = 'rollover', scope = 'report', headers = {} } = {}) {
  return fetch('http://127.0.0.1:' + port + '/api/' + route, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { ...bearer(dataDir, scope), 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function expectResponse(promise, status, code) {
  const response = await promise;
  const data = await response.json();
  assert.equal(response.status, status, JSON.stringify(data));
  if (code) assert.equal(data.error.code, code);
  return data;
}

async function fixture(t) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'rollover 项目 & ')));
  const dataDir = join(cwd, 'db');
  const port = await freePort();
  const http = new TestClient({ dataDir, port });
  let server = await startService(http.endpoint);
  const stop = async () => { await server?.close(); server = undefined; };
  const restart = async (dir = dataDir) => {
    await stop();
    server = await startService({ port, dataDir: dir });
  };
  t.after(async () => { await stop(); await rm(cwd, { recursive: true, maxRetries: 5 }); });
  const endpoint = ['--port', String(port), '--data-dir', dataDir];
  const opts = { cwd, windowsHide: true, timeout: 20000, env: {
    HOME: cwd, USERPROFILE: cwd, TMP: cwd, TEMP: cwd, TMPDIR: cwd, PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot, SITREPD_TASK: 'ambient',
  } };
  const health = await getHealth(http.endpoint);
  assert.deepEqual(health.rollover, { v: 1 });
  const db = health.database_id;
  const pins = { ...proposal, expect_database: db };
  const cli = async (flags, ep = endpoint) => JSON.parse((await run(executable,
    ['rollover', ...flags, ...ep, '--json'], opts)).stdout);
  const args = ['--expect-task', source, '--request-id', 'req-1', '--base-version', '1',
    '--expect-database', db, '--actor', 'lead', '--summary', proposal.summary, '--evidence', proposal.evidence,
    '--goal', proposal.goal, '--next', proposal.next];
  const unbound = ['--no-bind', '--task', source, ...args.slice(2)];
  const path = join(cwd, '.sitrepd', 'current.json');
  const pointer = { task_id: source, port, data_dir: dataDir, actor: 'lead', project: 'App' };
  const bind = async (patch = {}) => {
    await mkdir(join(cwd, '.sitrepd'), { recursive: true });
    await writeFile(path, JSON.stringify({ ...pointer, ...patch }));
    return readFile(path, 'utf8');
  };
  const api = (body, options) => post(port, dataDir, body, options);
  return { args, unbound, api, bind, cli, cwd, dataDir, db, endpoint, http, opts, path, pins, port, restart, stop };
}

async function failure(promise, status, code) {
  return promise.then(() => assert.fail('unexpected rollover'), e => {
    const { error } = JSON.parse(e.stderr);
    assert.equal(error.status, status, e.stderr);
    if (code) assert.equal(error.code, code, e.stderr);
    return error;
  });
}

const unsafeIds = ['f'.repeat(64), 'req-' + 'a'.repeat(66) + '-1', 'begin-' + 'd'.repeat(64),
  'password:' + 'x'.repeat(16), '..'];

test('four caller pins are mandatory even with ambient task, missing workspace and automatic startup', async t => {
  const { cli, args, unbound, opts, pins, cwd, endpoint, stop } = await fixture(t);
  await stop();
  const workspace = join(cwd, 'missing');
  const invalid = [
    ...[0, 2, 4, 6].map(i => args.filter((_, j) => j !== i && j !== i + 1)),
    ['--no-bind', ...args], [...args, '--task', source], ['--no-bind', ...args.slice(2)],
    [...unbound, '--expect-task', source], [...args, '--request-id', 'again'],
    ...unsafeIds.map(id => args.with(3, id)), args.with(7, 'A'.repeat(32)), args.with(5, '0'),
    args.with(5, String(Number.MAX_SAFE_INTEGER)), args.with(1, 'task-' + 'a'.repeat(64)),
  ];
  for (const flags of invalid) await failure(cli([...flags, '--workspace', workspace]), 400);
  const { client } = await adapter(opts, endpoint, ['--auto-start', '--enable-rollover-tool']);
  try {
    const bad = [...['task_id', 'request_id', 'expect_database', 'base_version'].map(key => ({ [key]: undefined })),
      ...unsafeIds.map(request_id => ({ request_id })), { no_bind: null }, { session_claim: 'a'.repeat(32) },
      { task_id: 'task-' + 'a'.repeat(64) }, { expect_database: '0' },
      { base_version: 1.2 }, { base_version: Number.MAX_SAFE_INTEGER }];
    for (const patch of bad) {
      const reply = await client.callTool({ name: 'rollover_task', arguments: { ...pins, workspace, ...patch } });
      assert.equal(reply.structuredContent.error.status, 400);
      assert.notEqual(reply.structuredContent.error.code, 'INVALID_WORKSPACE');
    }
  } finally { await client.close(); }
  await assert.rejects(readFile(workspace), { code: 'ENOENT' });
  await mkdir(workspace);
  await writeFile(join(workspace, '.sitrepd'), 'not a directory');
  await failure(cli([...args, '--workspace', workspace]), 400, 'INVALID_POINTER');
  await failure(cli(unbound), 503, 'SERVICE_UNAVAILABLE');
});

test('the tool is opt-in in every one-page session and recall combination', async t => {
  const { opts, endpoint } = await fixture(t);
  for (let mask = 0; mask < 8; ++mask) {
    const flags = ['--enable-session-tools', '--enable-recall-tool', '--enable-rollover-tool']
      .filter((_, i) => mask & (1 << i));
    const { client, call } = await adapter(opts, endpoint, mask === 4 ? [] : flags,
      mask === 4 ? { SITREPD_ENABLE_ROLLOVER_TOOL: '1' } : {});
    try {
      const { tools, nextCursor } = await client.listTools();
      assert.equal(nextCursor, undefined);
      assert.equal(tools.length, 5 + ((mask & 1) ? 2 : 0) + ((mask & 2) ? 1 : 0) + ((mask & 4) ? 1 : 0));
      const tool = tools.find(t => t.name === 'rollover_task');
      if (mask & 4) {
        assert.deepEqual(tool.inputSchema.required.sort(), [...Object.keys(proposal), 'expect_database'].sort());
      } else {
        assert.equal(tool, undefined);
        await call({}, 'UNKNOWN_TOOL');
      }
    } finally { await client.close(); }
  }
});

test('rollover requires native report access and strict, bounded, main-agent JSON', async t => {
  const { api, http, dataDir } = await fixture(t);
  await http.report(open(source));
  assert.equal((await (await fetch(http.url + 'api/health')).json()).rollover, undefined);
  await expectResponse(api(raw, { route: 'rollover?x' }), 400);
  await expectResponse(api(raw, { scope: 'read' }), 403);
  for (const key of ['cookie', 'x-sitrepd-web-auth', 'x-sitrepd-tab', 'origin', 'sec-fetch-site']) {
    assert.ok([401, 403].includes((await api(raw, { headers: { [key]: '1' } })).status));
  }
  for (const patch of [{ subagent: null }, { finish: { subagent: null } }, { start: { subagent: 'qa' } }]) {
    await expectResponse(api({ ...raw, ...patch }), 403, 'SUBAGENT_FORBIDDEN');
  }
  for (const request_id of unsafeIds) await expectResponse(api({ ...raw, request_id }), 400);
  await expectResponse(api('{"v":1,' + JSON.stringify(raw).slice(1)), 400);
  await expectResponse(api({ ...raw, detail: readToken(dataDir, 'report') }), 400);
  await expectResponse(api({ ...raw, detail: 'x'.repeat(40960) }), 413);
  await expectResponse(api({ ...raw, detail: '\u0001'.repeat(3500) }), 413);
  await expectResponse(api({ ...raw, expected_database_id: 'x' }), 400);
  for (const project of ['app', '', 'x'.repeat(65), 'App\0']) {
    await expectResponse(api({ ...raw, project }), 409, 'INVALID_PARENT_TASK');
  }
  for (const event_id of [finish, start]) {
    await expectResponse(api({ ...open('forge'), event_id }, { route: 'events' }), 400, 'INVALID_EVENT');
  }
  assert.equal((await http.get(source)).version, 1);
  const demo = await launch(t, 'en');
  await expectResponse(post(demo.port, demo.dataDir, raw), 403, 'READ_ONLY');
});

test('privacy precedes target collisions and project and replay checks', async t => {
  const { api, http } = await fixture(t);
  const restrict = project => expectResponse(api({ project, privacy: { policy: 'standard', allow_detail: false } },
    { route: 'privacy/policy', scope: 'admin' }), 200);
  await http.report(open(source));
  await http.report(open(target, 'Private'));
  await expectResponse(api(raw), 409, 'REQUEST_ID_CONFLICT');
  await restrict('Private');
  await expectResponse(api({ ...raw, project: 'Other', detail: 'blocked' }), 400, 'PRIVACY_BLOCKED');
  await expectResponse(api({ ...raw, project: '', detail: 'blocked' }), 400, 'PRIVACY_BLOCKED');
  const next = { ...raw, request_id: 'ok', detail: 'allowed' };
  await expectResponse(api(next), 200);
  await restrict('App');
  await expectResponse(api(next), 400, 'PRIVACY_BLOCKED');
  await expectResponse(api({ ...next, project: 'app' }), 400, 'PRIVACY_BLOCKED');
});

test('receipt identity survives restart and successor progress, including conflicts and incomplete pairs', async t => {
  const { api, http, stop, restart, dataDir } = await fixture(t);
  await http.report(open(source));
  const result = await expectResponse(api(raw), 200);
  const receipt = (task_id, event_id, seq, duplicate = false) => ({ task_id, event_id, seq, version: seq, duplicate });
  assert.deepEqual(result, { duplicate: false, finish: receipt(source, finish, 2), start: receipt(target, start, 1) });
  const [b, a] = await http.list();
  assert.equal(b.task_id, target);
  assert.equal(b.parent_task, source);
  assert.equal(b.updated_at, a.updated_at);
  await http.report({ v: 1, task_id: target, event_id: 'more', base_version: 1, actor: 'lead',
    type: 'progress', text: 'Read', next: 'Test' });
  await restart();
  assert.deepEqual(await expectResponse(api(raw), 200),
    { duplicate: true, finish: receipt(source, finish, 2, true), start: receipt(target, start, 1, true) });
  for (const patch of [{ base_version: 2 }, { actor: 'other' }, { summary: 'other' }, { evidence: 'changed' },
    { goal: 'changed' }, { next: 'changed' }, { detail: 'changed' }, { files: ['src/lib.rs'] }, { subtopic: 'topic' },
    { session_claim: '1'.repeat(32) }, { finish_parent_id: 'seed' }, { finish_files: [] }, { finish_detail: 'changed' }]) {
    await expectResponse(api({ ...raw, ...patch }), 409, 'REQUEST_ID_CONFLICT');
  }
  await stop();
  const db = new DatabaseSync(join(dataDir, 'sitrepd.sqlite'));
  try { db.prepare('DELETE FROM events WHERE task_id=? AND event_id=?').run(target, start); }
  finally { db.close(); }
  await restart();
  await expectResponse(api(raw), 409, 'REQUEST_ID_CONFLICT');
});

test('endpoint and binding checks precede writes, only a proven duplicate may skip rebinding', async t => {
  const { api, args, bind, cli, cwd, dataDir, http, path, port } = await fixture(t);
  await http.report(open(source));
  await http.report(open('other'));
  await failure(cli(args), 409, 'MISSING_BINDING');
  for (const task_id of [source, target]) {
    for (const endpoint of [{ port: await freePort() }, { data_dir: join(cwd, 'elsewhere') }]) {
      const before = await bind({ task_id, ...endpoint });
      await failure(cli(args), 409, 'ENDPOINT_MISMATCH');
      assert.equal(await readFile(path, 'utf8'), before);
    }
  }
  for (const task_id of [target, 'other']) {
    const before = await bind({ task_id });
    await failure(cli(args), 409, 'BINDING_CHANGED');
    assert.equal(await readFile(path, 'utf8'), before);
  }
  assert.equal((await http.get(source)).version, 1);
  await bind();
  await expectResponse(api(raw), 200);
  const replay = await cli(args);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.bound, true);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), {
    task_id: target, actor: 'lead', project: 'App', data_dir: dataDir, port,
  });
  const unchanged = await bind({ task_id: target, actor: 'new' });
  assert.equal((await cli(args)).bound, true);
  assert.equal(await readFile(path, 'utf8'), unchanged);
  await bind({ task_id: target, port: await freePort() });
  await failure(cli(args), 409, 'ENDPOINT_MISMATCH');
  const other = await bind({ task_id: 'other' });
  for (const absent of [false, true]) {
    if (absent) await rm(path);
    const receipt = await cli(args);
    assert.equal(receipt.warning, 'DUPLICATE_NOT_REBOUND');
    assert.equal(receipt.bound, false);
    assert.equal(receipt.duplicate, true);
    if (absent) await assert.rejects(readFile(path), { code: 'ENOENT' });
    else assert.equal(await readFile(path, 'utf8'), other);
  }
  assert.equal((await http.get(target)).version, 1);
  assert.equal((await http.get('other')).version, 1);
});

test('workspace privacy applies to both clients, while no-bind ignores pointers and ambient tasks', async t => {
  const { args, bind, cli, cwd, endpoint, http, opts, path, pins, unbound } = await fixture(t);
  const before = await bind({ task_id: 'other', port: await freePort() });
  await http.report(open(source));
  const config = join(cwd, '.sitrepd/config.json');
  const write = patch => writeFile(config, JSON.stringify({ v: 1, enabled: true, project: 'App', ...patch }));
  const { client, call } = await adapter(opts, endpoint);
  try {
    await write({ privacy: { policy: 'standard', allow_detail: false } });
    await failure(cli([...unbound, '--detail', 'hidden']), 400, 'PRIVACY_BLOCKED');
    await call({ ...pins, no_bind: true, detail: 'hidden' }, 'PRIVACY_BLOCKED');
    await call(pins, 'ENDPOINT_MISMATCH');
    await write({ port: await freePort() });
    await call({ ...pins, no_bind: true }, 'ENDPOINT_MISMATCH');
    await write({ project: 'app' });
    await failure(cli(unbound), 409, 'INVALID_PARENT_TASK');
    await write({});
    const out = await cli(unbound);
    assert.equal(out.bound, false);
    assert.equal(out.start.task_id, target);
    assert.equal((await call({ ...pins, no_bind: true })).duplicate, true);
    assert.equal(await readFile(path, 'utf8'), before);
    await call({ ...pins, task_id: target, base_version: 2, no_bind: true }, 'VERSION_CONFLICT');
    const id = 'begin-' + 'a'.repeat(64);
    await http.report(open(id));
    await bind({ task_id: id });
    const result = await call({ ...pins, task_id: id, workspace: cwd, files: ['src/lib.rs'], subtopic: 'Check' });
    assert.equal(result.bound, true);
    assert.equal(JSON.parse(await readFile(path, 'utf8')).task_id, result.task_id);
    await call({ ...pins, task_id: id, summary: 'mutated' }, 'REQUEST_ID_CONFLICT');
    await call({ ...open(result.task_id), event_id: finish }, 'INVALID_EVENT', 'report_event');
    await http.report(open('-pinned'));
    await bind({ task_id: '-pinned' });
    const hyphen = await cli(['--expect-task=-pinned', ...args.slice(2)]);
    assert.equal(hyphen.finish.task_id, '-pinned');
  } finally { await client.close(); }
});

test('MCP preserves late report errors after rolling over a task created with a request ID', async t => {
  const { cwd, endpoint, opts, pins, http } = await fixture(t);
  await mkdir(join(cwd, '.sitrepd'));
  await writeFile(join(cwd, '.sitrepd/config.json'), JSON.stringify({ v: 1, enabled: true, project: 'App' }));
  const { client, call } = await adapter(opts, endpoint);
  try {
    const begun = await call({ workspace: cwd, actor: 'lead', goal: 'Export', next: 'Verify',
      request_id: 'create-export' }, undefined, 'begin_task');
    const { task_id } = begun;
    assert.match(task_id, /^begin-[0-9a-f]{64}$/);
    const rollover = { ...pins, task_id, workspace: cwd, expect_database: begun.database_id };
    const result = await call(rollover);
    assert.equal(result.finish.task_id, task_id);
    const base_version = result.finish.version;
    const update = { task_id, actor: 'lead', type: 'progress', text: 'Late check', next: 'Review' };
    const event_id = 'late-report';
    const event = { ...update, v: 1, event_id, base_version };
    const { error } = await call(event, 'TASK_ENDED', 'report_event');
    assert.partialDeepStrictEqual(error, { status: 409, task_id, event_id, base_version });
    assert.equal((await call(update, 'TASK_ENDED', 'report_update')).error.status, 409);
    const changed = await call({ ...rollover, summary: 'Different result' }, 'REQUEST_ID_CONFLICT');
    assert.equal(changed.error.status, 409);
    const late = await call({ ...rollover, request_id: 'another', base_version, no_bind: true }, 'TASK_ENDED');
    assert.equal(late.error.status, 409);
    assert.equal((await http.get(task_id)).version, base_version);
  } finally { await client.close(); }
});

test('port reuse and replacing the pinned database produce distinct failures', async t => {
  const { api, cli, cwd, dataDir, db, endpoint, http, opts, pins, restart, stop, unbound } = await fixture(t);
  await http.report(open(source));
  await cli(unbound);
  const { client, call } = await adapter(opts, endpoint);
  try {
    const other = join(cwd, 'other');
    await restart(other);
    await failure(cli(unbound), 503, 'SERVICE_UNAVAILABLE');
    await call({ ...pins, no_bind: true }, 'SERVICE_UNAVAILABLE');
    await expectResponse(post(http.endpoint.port, other, { ...raw, expected_database_id: db }), 409, 'DATABASE_CHANGED');
    await stop();
    await rename(join(dataDir, 'sitrepd.sqlite'), join(dataDir, 'previous.sqlite'));
    await restart();
    await http.report(open(source));
    await failure(cli(unbound), 409, 'DATABASE_CHANGED');
    await call({ ...pins, no_bind: true }, 'DATABASE_CHANGED');
    await expectResponse(api({ ...raw, expected_database_id: db }), 409, 'DATABASE_CHANGED');
    assert.equal((await http.get(source)).version, 1);
  } finally { await client.close(); }
});

test('a corrupted queue blocks fresh writes on both sides but cannot obscure a committed receipt', async t => {
  const { api, http, cli, dataDir, unbound } = await fixture(t);
  await http.report(open(source));
  const dir = join(dataDir, 'outbox');
  await mkdir(dir, { mode: 0o700, recursive: true });
  await writeFile(join(dir, 'guard'), '', { mode: 0o600 });
  const corrupt = join(dir, 'bad');
  await writeFile(corrupt, 'broken');
  await failure(cli(unbound), 409, 'PENDING_DELIVERY');
  await expectResponse(api(raw), 409, 'PENDING_DELIVERY');
  await rm(corrupt);
  assert.equal((await cli(unbound)).duplicate, false);
  await writeFile(corrupt, 'broken');
  assert.equal((await cli(unbound)).duplicate, true);
});

test('uncertain delivery and pointer write failures retain all recovery coordinates', async t => {
  const { args, bind, cli, dataDir, db, http, opts, path, pins } = await fixture(t);
  const id = 'begin-' + 'b'.repeat(64);
  await http.report(open(id));
  const bodies = [];
  let mode = 'unsupported';
  const relay = createServer(async (req, res) => {
    if (mode === 'offline' && req.url.startsWith('/api/auth/proof?scope=report')) return req.socket.destroy();
    if (relayProof(req, res, dataDir)) return;
    const body = req.method === 'POST' ? await text(req) : undefined;
    if (mode === 'refuse' && req.url === '/api/rollover') {
      assert.equal(body, bodies[0]);
      return res.writeHead(403, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: { code: 'PRIVACY_BLOCKED' } }));
    }
    const reply = await forward(req, http, body);
    const result = await reply.json();
    if (req.url === '/api/health/full') result.port = relay.address().port;
    if (mode === 'unsupported') delete result.rollover;
    if (req.url === '/api/rollover') {
      assert.equal(reply.status, 200);
      bodies.push(body);
      if (mode === 'lose-first') {
        mode = 'refuse';
        return req.socket.destroy();
      }
      if (mode === 'drop') return req.socket.destroy();
      await rename(path, path + '.original');
      await mkdir(path);
    }
    res.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify(result));
  }).listen(0, '127.0.0.1');
  await once(relay, 'listening');
  t.after(() => relay.close());
  const port = relay.address().port;
  assert.notEqual(port, 4317);
  const before = await bind({ task_id: id, port });
  const endpoint = ['--port', String(port), '--data-dir', dataDir];
  const attempt = () => cli(args.with(1, id), endpoint);
  await failure(attempt(), 409, 'ROLLOVER_UNSUPPORTED');
  mode = 'offline';
  const unsent = await failure(attempt(), 503, 'NOT_SENT');
  assert.equal(bodies.length, 0);
  mode = 'lose-first';
  const refused = await failure(attempt(), 503, 'DELIVERY_UNCONFIRMED');
  assert.equal(mode, 'refuse');
  assert.equal(bodies.length, 1);
  assert.equal((await http.get(id)).status, 'done');
  assert.equal(await readFile(path, 'utf8'), before);
  mode = 'drop';
  const error = await failure(attempt(), 503, 'DELIVERY_UNCONFIRMED');
  assert.equal(error.queued, false);
  assert.equal(bodies.length, 4);
  assert.equal(new Set(bodies).size, 1);
  assert.equal(await readFile(path, 'utf8'), before);
  const { client, call } = await adapter(opts, endpoint);
  let retry;
  try {
    retry = (await call({ ...pins, task_id: id }, 'DELIVERY_UNCONFIRMED')).error;
  } finally { await client.close(); }
  assert.equal(bodies.length, 7);
  assert.equal(new Set(bodies).size, 1);
  mode = 'replace';
  const out = await attempt();
  assert.equal(out.bound, false);
  assert.equal(out.warning, 'BINDING_NOT_SYNCED');
  assert.equal(out.recovery_command, 'sitrepd use ' + out.start.task_id);
  assert.equal(out.duplicate, true);
  const coordinates = { request_id: 'req-1', previous_task_id: id, task_id: out.start.task_id, base_version: 1,
    expected_database_id: db, finish_event_id: out.finish.event_id, start_event_id: out.start.event_id, session_claim: null };
  for (const [key, value] of Object.entries(coordinates)) {
    assert.equal(unsent[key], value, key);
    assert.equal(refused[key], value, key);
    assert.equal(retry[key], value, key);
    assert.equal(error[key], value, key);
    assert.equal(out[key], value, key);
  }
  assert.equal((await http.get(id)).version, 2);
});
