import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { Agent, createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { TestClient, bearer, executable, forward, freePort, readToken, relayProof } from '../../dist/tests/backend.js';

const task_id = 'inspect:project';
const first = { task_id, event_id: 'e1' };
const legacy = { ...first, v: 1, type: 'start', base_version: 0, actor: 'lead',
  text: 'Check privacy', next: 'Inspect', session: 'old-stage' };
const native = { host: 'codex', native_session_id: 'private-main', turn_id: 'turn-canary' };
const links = '/api/session-links';
const dbName = 'session-links.sqlite';
const privateFields = /native_session_id|turn_id|session_ref|sref_[0-9a-f]{32}|private-(main|branch|later)|turn-canary/;
const location = ['--task', task_id, '--event', first.event_id];
const flags = ['--session-host', native.host, '--native-session-id', native.native_session_id, '--turn-id', native.turn_id];
const challenge = (dir, port, nonce) => createHmac('sha256', readToken(dir, 'session'))
  .update(`sitrepd-v2-proof:session:${nonce}:${port}`).digest('hex');

async function fixture(t, mode = 'locate', managed = false) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'sitrepd-session-')));
  const cwd = join(home, 'project'), dataDir = join(home, 'data');
  const port = await freePort(), http = new TestClient({ port, dataDir });
  const env = { HOME: home, USERPROFILE: home, TMP: home, TEMP: home, TMPDIR: home,
    PATH: home + delimiter + process.env.PATH, SystemRoot: process.env.SystemRoot,
    SITREPD_DATA_DIR: dataDir, SITREPD_PORT: String(port) };
  const options = { env, cwd, windowsHide: true };
  const cli = (...args) => promisify(execFile)(executable, args, { ...options, timeout: 15000 });
  const json = async (...args) => JSON.parse((await cli(...args, '--json')).stdout);
  const clients = [];
  let processHandle, stopped;
  const stop = async () => {
    processHandle?.kill();
    await stopped;
    processHandle = undefined;
  };
  t.after(async () => {
    await Promise.all(clients.map(client => client.close()));
    await stop();
    if (existsSync(join(dataDir, 'daemon.json'))) await cli('down');
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  });
  await mkdir(cwd);
  const switches = mode === 'off' ? [] : ['--session-trace', ...(mode === 'query' ? ['--allow-session-query'] : [])];
  const serve = async (...args) => {
    processHandle = spawn(executable, ['serve', ...args], options);
    stopped = once(processHandle, 'close');
    const err = text(processHandle.stderr);
    await Promise.race([once(processHandle.stdout, 'data'), stopped.then(async () => { throw Error(await err); })]);
  };
  if (!managed) await serve(...switches);
  if (mode !== 'off') await cli('enable', ...switches);

  // Even direct HTTP probes verify the session proof on the same socket.
  async function api(path, scope, body, status = 200) {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const send = (path, headers, body) => new Promise((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port, path, agent, method: body ? 'POST' : 'GET',
        headers: { ...headers, ...(body && { 'content-type': 'application/json' }) } }, resolve);
      req.on('error', reject).setTimeout(5000, () => req.destroy()).end(JSON.stringify(body));
    });
    try {
      if (scope === 'session') {
        const nonce = randomBytes(16).toString('hex');
        const proof = await send('/api/auth/proof?scope=session&nonce=' + nonce, {});
        assert.ok(JSON.parse(await text(proof)).proof === challenge(dataDir, port, nonce));
      }
      const reply = await send(path, typeof scope === 'string' ? bearer(dataDir, scope) : scope, body);
      if (scope === 'session') assert.ok(reply.req.reusedSocket);
      const raw = await text(reply);
      assert.equal(reply.statusCode, status, path);
      assert.equal(reply.headers['cache-control'], 'no-store');
      return JSON.parse(raw);
    } finally {
      agent.destroy();
    }
  }

  async function mcp(enable = false) {
    const client = new Client({ name: 'trace-test', version: '1' });
    clients.push(client);
    await client.connect(new StdioClientTransport({ command: executable, env, cwd,
      args: ['mcp', ...(enable ? ['--enable-session-tools'] : [])] }));
    const page = await client.listTools();
    const names = ['report_event', 'get_task', 'begin_task', 'report_update', 'get_handoff'];
    if (enable || env.SITREPD_ENABLE_SESSION_TOOLS === '1') names.push('locate_session', 'query_session');
    assert.ok(!('nextCursor' in page));
    assert.deepEqual(page.tools.map(tool => tool.name).sort(), names.sort());
    for (const tool of page.tools.filter(tool => tool.name.endsWith('_session'))) {
      assert.equal(tool.annotations?.readOnlyHint, true);
      assert.equal(tool.inputSchema.additionalProperties, false);
    }
    return async (name, args, error) => {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, !!error, name);
      if (error) assert.equal(result.structuredContent.error.code, error);
      assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
      return result.structuredContent;
    };
  }
  return { cli, json, api, mcp, home, cwd, env, dataDir, http, serve, stop };
}

test('trace defaults off and workspace opt-ins are explicit, previewable and reversible', async t => {
  const { cli, json, mcp, api, env, dataDir, cwd, http } = await fixture(t, 'off');
  const config = join(cwd, '.sitrepd/config.json');
  env.CODEX_THREAD_ID = native.native_session_id;
  const preview = await cli('enable', '--session-trace', '--allow-session-query', '--dry-run');
  assert.match(preview.stdout, /"allow_read_query": true/);
  assert.ok(!existsSync(config));
  await cli('enable');
  await cli('start', 'Check', '--task', task_id, '--event-id', 'e1', '--actor', 'codex', '--next', 'Verify');
  await assert.rejects(cli('progress', 'Check', '--next', 'Again', ...flags));
  await assert.rejects(cli('session', 'locate', ...location));
  assert.equal((await http.get(task_id)).version, 1);
  const off = await mcp();
  await off('locate_session', first, 'UNKNOWN_TOOL');
  for (const body of [undefined, { ...first, ...native }]) {
    assert.equal((await api(links, 'read', body, 403)).error.code, 'SESSION_TRACE_DISABLED');
  }
  assert.partialDeepStrictEqual(await json('doctor'), {
    session_trace: { state: 'disabled', server: 'disabled' }, security: { tokens: { session: false } },
  });
  await cli('enable', '--session-trace', '--allow-session-query');
  const trace = async () => JSON.parse(await readFile(config, 'utf8')).session_trace;
  assert.deepEqual(await trace(), { enabled: true, allow_read_query: true });
  await cli('enable', '--no-allow-session-query');
  assert.deepEqual(await trace(), { enabled: true, allow_read_query: false });
  await cli('enable', '--no-session-trace');
  assert.ok(!(await trace())?.enabled);
  await cli('disable');
  assert.equal((await http.get(task_id)).version, 1);
  assert.ok(!(await readdir(dataDir)).some(name => name.startsWith('session')));
});

test('link writes validate secrets, identifiers and committed rows before creating private storage', async t => {
  const { dataDir, http, api, json, cli } = await fixture(t);
  const token = readToken(dataDir, 'session');
  const post = (fields, status) => api(links, 'session', { ...first, ...native, ...fields }, status);
  assert.equal((await post({}, 404)).error.code, 'SESSION_EVENT_NOT_FOUND');
  const rejected = await api('/api/events', 'report', { ...legacy, detail: token }, 400);
  assert.ok(!JSON.stringify(rejected).includes(token));
  assert.equal(rejected.error.code, 'SECRET_DETECTED');
  assert.deepEqual(await http.report(legacy), { ...first, seq: 1, version: 1, duplicate: false });
  for (const field of ['native_session_id', 'turn_id']) {
    for (const secret of ['ghp_' + 'A'.repeat(36), token]) {
      const failure = await post({ [field]: secret }, 400);
      assert.ok(!JSON.stringify(failure).includes(secret));
      assert.equal(failure.error.code, 'SECRET_DETECTED');
    }
    for (const unsafe of ['--help', 'x y', 'x;y', 'x\ny', 'x$(echo)', 'x'.repeat(1024)]) {
      await post({ [field]: unsafe }, 400);
    }
  }
  await post({ host: '../unknown' }, 400);
  await assert.rejects(cli('progress', 'Unsafe ID', '--task', task_id, '--next', 'Verify',
    '--session-host', 'codex', '--native-session-id=x;y'));
  await assert.rejects(cli('session', 'locate', ...location), /SESSION_LINK_NOT_FOUND/);
  assert.ok(!(await readdir(dataDir)).some(name => name.startsWith(dbName)));
  const { duplicate, session_ref } = await post({});
  assert.equal(duplicate, false);
  assert.match(session_ref, /^sref_[a-f0-9]{32}$/);
  assert.partialDeepStrictEqual(await post({}), { duplicate: true, session_ref });
  for (const change of [{ host: 'claude' }, { native_session_id: 'another' }, { turn_id: null }]) {
    assert.equal((await post(change, 409)).error.code, 'SESSION_LINK_CONFLICT');
  }
  const locationByRef = await json('session', 'locate', '--ref', session_ref);
  assert.deepEqual(locationByRef, await api(links + '/' + session_ref, 'session'));
  assert.partialDeepStrictEqual(locationByRef, { ...first, ...native, session_ref, seq: 1 });
  const state = await http.get(task_id);
  assert.equal(state.version, 1);
  assert.equal(state.events[0].session, legacy.session);
  assert.equal(state.subtopic, legacy.session);
});

async function pair(http, cli) {
  const browser = { origin: new URL(http.url).origin, 'sec-fetch-site': 'same-origin',
    'x-sitrepd-web-auth': '1', 'content-type': 'application/json' };
  async function web(path, name, headers = {}) {
    const reply = await fetch(http.url + 'api/web-auth/' + path, {
      method: 'POST', headers: { ...browser, ...headers }, body: '{}', redirect: 'error',
    });
    assert.ok(reply.ok);
    const { tab_proof, code } = await reply.json();
    const cookie = reply.headers.getSetCookie().find(s => s.startsWith('sitrepd_' + name + '_')).split(';')[0];
    return { code, headers: { cookie, 'x-sitrepd-tab': tab_proof } };
  }
  const start = await web('start', 'pair');
  await cli('pair', start.code);
  return (await web('poll', 'ro', start.headers)).headers;
}

function inspect(path, check) {
  const db = new DatabaseSync(path);
  try { check(db); } finally { db.close(); }
}

test('main, branch and later sessions stay out of ordinary reads, Web pairing and the v1 database', async t => {
  const { dataDir, http, api, cli, json, mcp, stop } = await fixture(t);
  const start = await cli('start', 'Audit', '--task', task_id, '--event-id', 'e1', '--next', 'Assign', ...flags);
  const branch = await cli('progress', 'Checked', '--task', task_id, '--event-id', 'e2', '--next', 'Analyze',
    '--subagent', 'qa', '--parent', 'e1', '--session-host', 'claude', '--native-session-id', 'private-branch');
  const later = await cli('decision', 'Adopted', '--task', task_id, '--event-id', 'e3', '--next', 'Ship',
    '--session-host', 'generic', '--native-session-id', 'private-later');
  const list = await json('session', 'list', '--task', task_id);
  const state = await http.get(task_id);
  assert.deepEqual(list.links, (await api(links + '?task_id=' + task_id, 'session')).links);
  assert.equal(list.links.length, 3);
  assert.equal(new Set(list.links.map(row => row.session_ref)).size, 3);
  const hosts = [native, { host: 'claude', native_session_id: 'private-branch' },
    { host: 'generic', native_session_id: 'private-later' }];
  for (const [i, row] of list.links.entries()) {
    const { event_id, seq, received_at, subagent } = state.events[i];
    assert.partialDeepStrictEqual(row, { task_id, event_id, seq: i + 1, received_at, ...hosts[i],
      subagent: subagent ?? null, capabilities: { can_locate: true, can_read_only_query: false } });
    assert.equal(seq, row.seq);
    assert.equal(state.events[i].session, undefined);
    assert.deepEqual(await json('session', 'locate', '--task', task_id, '--event', event_id), row);
  }

  const web = await pair(http, cli);
  const webTask = await api('/api/tasks/' + task_id, web);
  assert.deepEqual(webTask, state);
  for (const scope of ['read', 'report', 'admin', web]) {
    const code = scope === web ? 401 : 403;
    await api(links, scope, { ...first, ...native }, code);
    await api(links + '?task_id=' + task_id, scope, undefined, code);
    await api(links + '/' + list.links[0].session_ref, scope, undefined, code);
  }
  await api('/api/tasks', 'session', undefined, 403);
  await api('/api/reminders/inspect%3Aproject?version=1', 'session', undefined, 403);
  await api('/api/events', 'session', legacy, 403);
  const call = await mcp(true);
  const doctor = await json('doctor');
  assert.partialDeepStrictEqual(doctor, {
    session_trace: { state: 'enabled (locate only)', server: 'enabled (locate only)' },
    security: { tokens: { session: true }, permissions: { session: 'ok', [dbName]: 'ok' } },
  });
  assert.ok(!JSON.stringify(doctor).includes(readToken(dataDir, 'session')));
  const html = await fetch(http.url);
  assert.ok(html.ok);
  for (const value of [start, branch, later, await http.list(), state, await api('/api/tasks', web), await html.text(),
    await json('resume', task_id, '--full'), await json('resume', task_id, '--compact'), doctor,
    await call('get_task', { task_id }), await call('get_handoff', { task_id }),
    await call('get_handoff', { task_id, mode: 'full' })]) {
    assert.doesNotMatch(JSON.stringify(value), privateFields);
  }
  await stop();
  inspect(join(dataDir, 'sitrepd.sqlite'), db => {
    for (const row of db.prepare('SELECT payload FROM events UNION ALL SELECT snapshot FROM tasks').all()) {
      assert.doesNotMatch(row.payload, privateFields);
      assert.ok(!row.payload.includes('"host"'));
    }
  });
});

test('MCP and CLI require both query grants and cannot bypass session authorization', async t => {
  const { cli, json, mcp, env, http, api, dataDir } = await fixture(t);
  await http.report(legacy);
  await api(links, 'session', { ...first, ...native });
  const normal = await mcp();
  await normal('query_session', first, 'UNKNOWN_TOOL');
  env.SITREPD_ENABLE_SESSION_TOOLS = '1';
  const call = await mcp();
  assert.deepEqual(await call('locate_session', first), await json('session', 'locate', ...location));
  await call('query_session', first, 'SESSION_QUERY_DISABLED');
  await call('resume_session', first, 'UNKNOWN_TOOL');
  await call('continue_session', first, 'UNKNOWN_TOOL');
  await cli('enable', '--allow-session-query');
  await assert.rejects(cli('session', 'query', ...location), /SESSION_QUERY_DISABLED/);
  await call('query_session', first, 'SESSION_QUERY_DISABLED');
  await unlink(join(dataDir, 'session.token'));
  await assert.rejects(cli('session', 'locate', ...location));
  await call('locate_session', first, 'SERVICE_UNAVAILABLE');
});

test('opted-in query degrades safely, manual hints never invoke host binaries, and begin uses host metadata', async t => {
  const { cli, json, mcp, home, env, http } = await fixture(t, 'query');
  assert.equal((await json('doctor')).session_trace.state, 'enabled (locate + read-query)');
  for (const host of ['codex', 'claude', 'agy', 'generic']) {
    const win = process.platform === 'win32';
    await writeFile(join(home, host + (win ? '.cmd' : '')), win
      ? '@echo called > "%USERPROFILE%\\invoked"\r\n' : '#!/bin/sh\necho called > "$HOME/invoked"\n', { mode: 0o700 });
  }
  env.CODEX_THREAD_ID = 'private-main';
  env.CLAUDE_CODE_SESSION_ID = 'private-branch';
  const begin = await json('begin', 'Audit', '--request-id', 'unique', '--actor', 'lead',
    '--session-host', 'codex', '--next', 'Assign');
  assert.equal(begin.action, 'created');
  assert.doesNotMatch(JSON.stringify(begin), privateFields);
  const task_id = begin.task_id;
  for (const host of ['claude', 'agy', 'generic']) {
    await cli('progress', 'Update', '--task', task_id, '--event-id', host, '--next', 'Continue',
      '--session-host', host, ...(host === 'claude' ? [] : ['--native-session-id', 'manual-' + host]));
  }
  const call = await mcp(true);
  const commands = { codex: 'codex resume private-main', claude: 'claude --resume private-branch' };
  for (const { event_id } of (await http.get(task_id)).events) {
    const target = ['--task', task_id, '--event', event_id];
    const row = await json('session', 'locate', ...target);
    const query = await json('session', 'query', ...target);
    assert.partialDeepStrictEqual(query, { status: 'unsupported', location: row });
    assert.ok(query.reason);
    assert.deepEqual(await call('query_session', { task_id, event_id }), query);
    const hint = await json('session', 'resume-hint', ...target);
    const command = commands[row.host];
    if (command) assert.partialDeepStrictEqual(hint, { status: 'supported', command, auto_resume: false });
    else assert.equal(hint.status, 'unsupported');
  }
  assert.equal((await json('session', 'list', '--task', task_id)).links.length, 4);
  await cli('enable', '--no-allow-session-query');
  await assert.rejects(cli('session', 'query', '--task', task_id, '--event', 'claude'), /SESSION_QUERY_DISABLED/);
  await call('query_session', { task_id, event_id: 'claude' }, 'SESSION_QUERY_DISABLED');
  await cli('disable');
  await call('locate_session', { task_id, event_id: 'claude' }, 'SESSION_TRACE_DISABLED');
  assert.ok(!existsSync(join(home, 'invoked')));
});

test('start forwards a locate-only workspace even when the environment grants queries', async t => {
  const { cli, json, api, env } = await fixture(t, 'locate', true);
  env.SITREPD_ALLOW_SESSION_QUERY = '1';
  await cli('start', 'Check', '--task', task_id, '--event-id', first.event_id, '--next', 'Verify', ...flags);
  assert.equal((await json('doctor')).session_trace.server, 'enabled (locate only)');
  const path = links + '?' + new URLSearchParams({ ...first, action: 'query' });
  assert.equal((await api(path, 'session', undefined, 403)).error.code, 'SESSION_QUERY_DISABLED');

  // Explicit service commands use server grants. The workspace still vetoes the CLI query.
  await cli('restart', '--session-trace');
  assert.equal((await api(path, 'session')).status, 'unsupported');
  await assert.rejects(cli('session', 'query', ...location), /SESSION_QUERY_DISABLED/);
});

test('begin honors an explicit workspace opt-out despite both server environment grants', async t => {
  const { cli, json, env, dataDir } = await fixture(t, 'off', true);
  await cli('enable', '--no-session-trace');
  env.SITREPD_SESSION_TRACE = env.SITREPD_ALLOW_SESSION_QUERY = '1';
  assert.equal((await json('begin', 'Check', '--actor', 'lead', '--next', 'Verify')).action, 'created');
  assert.equal((await json('doctor')).session_trace.server, 'disabled');
  assert.ok(!existsSync(join(dataDir, 'session.token')));
  assert.ok(!existsSync(join(dataDir, dbName)));
});

test('start retains server environment grants when the workspace omits session settings', async t => {
  const { cli, json, env } = await fixture(t, 'off', true);
  await cli('enable');
  env.SITREPD_SESSION_TRACE = env.SITREPD_ALLOW_SESSION_QUERY = '1';
  await cli('start', 'Check', '--task', task_id, '--event-id', first.event_id, '--next', 'Verify', ...flags);
  assert.equal((await json('doctor')).session_trace.server, 'enabled (locate + read-query)');
  assert.equal((await json('session', 'query', ...location)).status, 'unsupported');
});

test('workspace opt-in bootstraps a managed server and a disabled restart seals retained history', async t => {
  const { cli, json, api, http, dataDir } = await fixture(t, 'query', true);
  assert.ok(!existsSync(dataDir));
  await cli('start', 'Test', '--task', task_id, '--event-id', first.event_id, '--next', 'Investigate', ...flags);
  assert.equal((await json('session', 'query', ...location)).status, 'unsupported');
  for (const [type, ...args] of [
    ['problem', '--next', 'Resolve'], ['resolve', '--ref', 'problem', '--evidence', 'Checked', '--next', 'Ask'],
    ['ask', '--next', 'Wait'], ['answer', '--ref', 'ask', '--next', 'Close'], ['finish', '--evidence', 'Verified'],
  ]) {
    await cli(type, 'Test', '--task', task_id, '--event-id', type, ...args, ...flags);
  }
  const history = await json('session', 'list', '--task', task_id);
  assert.equal(history.links.length, 6);
  const token = readToken(dataDir, 'session');
  await cli('restart');
  await assert.rejects(cli('session', 'locate', ...location), /SESSION_TRACE_DISABLED/);
  const leak = await api('/api/events', 'report', { ...legacy, detail: token }, 400);
  assert.equal(leak.error.code, 'SECRET_DETECTED');
  assert.ok(!JSON.stringify(leak).includes(token));
  assert.equal((await http.get(task_id)).version, 6);
  await cli('restart', '--session-trace');
  assert.deepEqual(await json('session', 'list', '--task', task_id), history);
  await cli('down');
});

test('losing a valid session proof socket warns once and never resends the committed event', async t => {
  const { cli, http, dataDir } = await fixture(t);
  await http.report(legacy);
  const port = await freePort();
  let commits = 0, challenges = 0, sessionCredentials = 0;
  const relay = createServer(async (req, res) => {
    if (req.headers.authorization === bearer(dataDir, 'session').authorization) sessionCredentials++;
    const url = new URL(req.url, http.url);
    if (url.pathname === '/api/auth/proof' && url.searchParams.get('scope') === 'session') {
      assert.equal(commits, 1);
      challenges++;
      const proof = challenge(dataDir, port, url.searchParams.get('nonce'));
      return res.writeHead(200, { connection: 'close' }).end(JSON.stringify({ proof }));
    }
    if (relayProof(req, res, dataDir)) return;
    const body = req.method === 'POST' ? await text(req) : undefined;
    const reply = await forward(req, http, body);
    const data = await reply.json();
    if (req.url === '/api/health/full') data.port = port;
    if (req.url === '/api/events') {
      assert.ok(reply.ok);
      assert.doesNotMatch(body, privateFields);
      commits++;
    }
    res.writeHead(reply.status).end(JSON.stringify(data));
  }).listen(port, '127.0.0.1');
  await once(relay, 'listening');
  try {
    const result = await cli('progress', 'Commit', '--event-id', 'ack', '--next', 'Verify',
      '--task', task_id, '--port', String(port), ...flags);
    assert.deepEqual(JSON.parse(result.stdout), { task_id, event_id: 'ack', seq: 2, version: 2, duplicate: false });
    assert.match(result.stderr, /event committed, session unlinked/);
    assert.equal(commits, 1);
    assert.equal(challenges, 1);
    assert.equal(sessionCredentials, 0);
    assert.equal((await http.get(task_id)).version, 2);
    assert.ok(!existsSync(join(dataDir, dbName)));
  } finally {
    await promisify(relay.close.bind(relay))();
  }
});

test('restored history invalidates stale links and offline purge includes all private journals', async t => {
  const { api, http, cli, dataDir, stop, serve } = await fixture(t);
  const main = join(dataDir, 'sitrepd.sqlite'), sidecar = join(dataDir, dbName);
  const token = join(dataDir, 'session.token');
  await http.report(legacy);
  const { session_ref } = await api(links, 'session', { ...first, ...native });
  if (process.platform !== 'win32') {
    for (const path of [token, sidecar]) assert.equal((await stat(path)).mode & 0o777, 0o600);
  }
  await stop();
  inspect(sidecar, db => db.exec("UPDATE session_links SET native_session_id='unsafe;command'"));
  await serve('--session-trace');
  await assert.rejects(cli('session', 'resume-hint', ...location), /INVALID_SESSION/);
  await stop();
  inspect(sidecar, db => db.prepare('UPDATE session_links SET native_session_id=?').run(native.native_session_id));
  inspect(main, db => db.exec("UPDATE events SET received_at='restored'"));
  await serve('--session-trace');
  for (const path of [links + '/' + session_ref, links + '?task_id=' + task_id]) {
    assert.equal((await api(path, 'session', undefined, 409)).error.code, 'SESSION_EVENT_MISMATCH');
  }
  await assert.rejects(cli('session', 'locate', ...location), /SESSION_EVENT_MISMATCH/);
  await stop();
  const purge = (...args) => cli('purge-history', '--confirm', ...args);
  const alias = join(dataDir, 'alias');
  await link(sidecar, alias);
  await assert.rejects(purge());
  await unlink(alias);
  assert.ok(existsSync(main) && existsSync(sidecar));
  if (process.platform !== 'win32') {
    await symlink(sidecar, sidecar + '-journal');
    await assert.rejects(purge('--dry-run'));
    await unlink(sidecar + '-journal');
  }
  const files = [sidecar, ...['-wal', '-shm', '-journal'].map(s => sidecar + s)];
  for (const path of files.slice(1)) await writeFile(path, '', { mode: 0o600 });
  const preview = await purge('--dry-run');
  for (const path of files) assert.ok(existsSync(path) && preview.stdout.includes(path));
  await purge();
  for (const path of [main, ...files]) assert.ok(!existsSync(path));
  assert.ok(existsSync(token));
});

test('explicit read endpoints use their own credentials and respect workspace restrictions', async t => {
  const { cli, json, mcp, api, http, home, dataDir, env } = await fixture(t, 'query');
  await http.report(legacy);
  await api(links, 'session', { ...first, ...native });
  const other = join(home, 'other');
  await cli('enable', '--port', String(await freePort()), '--data-dir', other);
  const endpoint = ['--port', env.SITREPD_PORT, '--data-dir', dataDir];
  const list = await json('session', 'list', '--task', task_id, ...endpoint);
  assert.equal(list.links[0].native_session_id, native.native_session_id);
  const call = await mcp(true);
  assert.deepEqual(await call('locate_session', first), list.links[0]);
  assert.equal((await call('query_session', first)).status, 'unsupported');
  await cli('enable', '--no-allow-session-query');
  await assert.rejects(cli('session', 'query', ...location, ...endpoint), /SESSION_QUERY_DISABLED/);
  await call('query_session', first, 'SESSION_QUERY_DISABLED');
  await cli('enable', '--no-session-trace');
  await assert.rejects(cli('session', 'locate', ...location, ...endpoint), /SESSION_TRACE_DISABLED/);
  await call('locate_session', first, 'SESSION_TRACE_DISABLED');
  assert.ok(!existsSync(other));
});
