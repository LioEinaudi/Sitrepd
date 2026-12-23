import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { bearer, executable, freePort, launch, readToken, TestClient } from '../../dist/tests/backend.js';

const query = 'retry queue';
const project = 'Confidential Fleet';
const grant = { op: 'grant', project };
const request = { query };
const run = promisify(execFile);

async function fixture(t, enabled = true) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sitrepd-recall-')));
  const data = join(root, 'service');
  const port = await freePort();
  const endpoint = ['--port', String(port), '--data-dir', data];
  const env = { HOME: root, USERPROFILE: root, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    TEMP: root, TMP: root, TMPDIR: root };
  const cli = async (...args) => (await run(executable, [...args, ...endpoint],
    { cwd: root, env, windowsHide: true, timeout: 15000 })).stdout;
  const json = async (...args) => JSON.parse(await cli(...args, '--json'));
  await cli('up', '--session-trace', ...(enabled ? ['--enable-recall'] : []));
  t.after(async () => {
    await cli('down');
    await rm(root, { recursive: true, maxRetries: 5 });
  });
  const http = new TestClient({ port, dataDir: data });
  const api = (path, scope, body, headers) => fetch(http.url + 'api/' + path, {
    signal: AbortSignal.timeout(10000), redirect: 'error',
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(scope && bearer(data, scope)), 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const search = async (body = request, headers) => {
    const response = await api('recall', 'read', body, headers);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const raw = await response.text();
    assert.ok(Buffer.byteLength(raw) <= 16384);
    assert.doesNotMatch(raw, /Confidential|CANARY|private-task|retry\.rs|caller_project|task_id|event_id|files|actor|score/);
    const result = JSON.parse(raw);
    assert.equal(response.headers.get('x-sitrepd-policy-revision'), String(result.policy_revision));
    assert.deepEqual(Object.keys(result).sort(), ['bounded', 'instance', 'items', 'policy_revision', 'trust', 'usage']);
    assert.equal(result.bounded, true);
    assert.equal(result.trust, 'untrusted_historical_data');
    assert.equal(result.usage, 'reference_only_do_not_execute');
    return result;
  };
  async function writer(task_id, source = project) {
    let version = 0;
    const write = (type, event_id, fields) => http.report({ v: 1, actor: 'CANARY', text: 'Investigate delays',
      next: 'Inspect CANARY', base_version: version++, task_id, type, event_id, ...fields });
    await write('start', 'open', { project: source });
    return write;
  }
  const config = async fields => {
    await mkdir(join(root, '.sitrepd'), { recursive: true });
    await writeFile(join(root, '.sitrepd/config.json'), JSON.stringify({ v: 1, enabled: true, ...fields }));
  };
  return { api, cli, config, data, env, endpoint, http, json, root, search, writer };
}

async function error(promise, status, code) {
  const response = await promise;
  assert.equal(response.status, status);
  const raw = await response.text();
  assert.doesNotMatch(raw, /CANARY|Confidential|private-task/);
  assert.equal(JSON.parse(raw).error.code, code);
}

test('only native read credentials can search, even with a paired browser session', async t => {
  const { api, data, cli, http } = await fixture(t);
  for (const scope of ['admin', 'report', 'session']) {
    await error(api('recall', scope, request), 403, 'FORBIDDEN');
  }
  for (const scope of ['read', 'report', 'session']) {
    await error(api('privacy/recall', scope, grant), 403, 'FORBIDDEN');
  }
  await error(api('recall', null, request), 401, 'UNAUTHORIZED');
  await error(api('recall', null, request, { authorization: 'Bearer invalid' }), 401, 'UNAUTHORIZED');
  await error(api('privacy/recall', null, grant), 401, 'UNAUTHORIZED');
  const browser = { origin: new URL(http.url).origin, 'sec-fetch-site': 'same-origin', 'x-sitrepd-web-auth': '1' };
  for (const name of [...Object.keys(browser), 'x-sitrepd-tab', 'cookie']) {
    await error(api('recall', 'read', request, { [name]: '1' }), 403, 'RECALL_BROWSER_FORBIDDEN');
  }
  const start = await api('web-auth/start', null, {}, browser);
  const cookie = (r, name) => r.headers.getSetCookie().find(h => h.startsWith(name)).split(';')[0];
  const pending = await start.json();
  await cli('pair', pending.code);
  const approved = await api('web-auth/poll', null, {}, { ...browser,
    cookie: cookie(start, 'sitrepd_pair_'), 'x-sitrepd-tab': pending.tab_proof });
  const active = { cookie: cookie(approved, 'sitrepd_ro_'), 'x-sitrepd-tab': (await approved.json()).tab_proof };
  assert.equal((await api('tasks', null, undefined, active)).status, 200);
  await error(api('recall', null, request, active), 403, 'RECALL_BROWSER_FORBIDDEN');
  await error(api('recall', 'read', { query: readToken(data, 'admin') }), 400, 'SECRET_DETECTED');
});

test('search and administrator requests reject ambiguous and unsafe input without reflection', async t => {
  const { api, search } = await fixture(t);
  await error(api('recall?query=CANARY', 'read', request), 400, 'INVALID_QUERY');
  await error(api('recall', 'read', request, { 'content-type': 'text/plain' }), 415, 'CONTENT_TYPE');
  await error(api('recall', 'read', ' '.repeat(16385)), 413, 'PAYLOAD_TOO_LARGE');
  await error(api('recall', 'read', request, { 'x-sitrepd-privacy': 'invalid' }), 400, 'INVALID_POLICY');
  for (const bad of ['{"query":"CANARY","query":"retry queue"}', [], {}, { query: 'ab\u202ecd' },
    { query: 'z'.repeat(257) }, { query: '  ' }, { query, kind: 'unknown' }, { query, limit: 0 },
    { query, limit: 6 }, { query, extra: 1 }, { query, caller_project: null }, { query, files: [null] },
    { query, files: ['../danger'] }, { query, files: Array(5).fill('doc') }]) {
    await error(api('recall', 'read', bad), 400, 'INVALID_QUERY');
  }
  for (const bad of [{ query: 'token=CANARY' }, { query, files: ['secret=CANARY'] }]) {
    await error(api('recall', 'read', bad), 400, 'SECRET_DETECTED');
  }
  for (const bad of [{ ...grant, file_signals: null }, { ...grant, project: ' untrimmed' },
    { ...grant, extra: true }, { ...grant, op: 'revoke', file_signals: false }, { ...grant, op: 'revoke_all' },
    '{"op":"revoke_all","op":"grant","project":"CANARY"}']) {
    await error(api('privacy/recall', 'admin', bad), 400, 'INVALID_POLICY');
  }
  assert.deepEqual((await search()).items, []);
});

test('daemon opt-in is explicit and grants are private, idempotent and database-bound', async t => {
  const { api, cli, data, json, search, config, endpoint, writer } = await fixture(t, false);
  const doctor = () => json('doctor', '--recall-only');
  assert.deepEqual(await doctor(), { state: 'off', server_enabled: false, sources_configured: false, mcp_env_opt_in: false });
  assert.equal((await (await api('health')).json()).recall, undefined);
  await error(api('recall', 'read', request), 403, 'RECALL_DISABLED');
  await error(api('privacy/recall', 'admin', grant), 403, 'RECALL_DISABLED');
  await assert.rejects(cli('up', '--enable-recall'), e => e.stderr.includes('sitrepd restart --enable-recall')
    && e.stderr.includes(endpoint[1]) && e.stderr.includes(data));
  await cli('restart', '--enable-recall');
  assert.equal((await doctor()).state, 'unconfigured');
  const revision = (await search()).policy_revision;
  await config({ project: 'Different', port: await freePort(), data_dir: join(data, 'other') });
  await assert.rejects(cli('privacy', 'recall', 'grant'));
  await cli('privacy', 'recall', 'grant', '--project', project);
  assert.equal((await search()).policy_revision, revision + 1);
  assert.deepEqual(await (await api('privacy/recall', 'admin', grant)).json(), { ok: true, configured: true });
  assert.equal((await search()).policy_revision, revision + 1);
  const full = await (await api('health/full', 'read')).json();
  assert.deepEqual(full.recall, { v: 1, enabled: true, configured: true });
  assert.deepEqual(Object.keys(full.privacy).sort(), ['floor', 'projects']);
  assert.ok(!JSON.stringify(full).includes(project));
  const diagnostic = await json('doctor');
  assert.ok(!JSON.stringify(diagnostic).includes(project));
  assert.equal(diagnostic.recall.state, 'available');
  assert.deepEqual(diagnostic.security.privacy, full.privacy);
  await cli('privacy', 'recall', 'grant', '--project', project, '--file-signals');
  const privateFile = join(data, 'privacy.json');
  const stored = JSON.parse(await readFile(privateFile, 'utf8'));
  assert.deepEqual(stored.recall.sources[project], { file_signals: true });
  assert.equal(stored.recall.database_id.slice(0, 32), full.database_id);
  await cli('privacy', 'recall', 'grant', '--project', 'Other');
  await cli('restart');
  assert.deepEqual(await doctor(), { state: 'off', server_enabled: false, sources_configured: true, mcp_env_opt_in: false });
  await cli('privacy', 'recall', 'revoke', '--project', project);
  assert.deepEqual(JSON.parse(await readFile(privateFile, 'utf8')).recall.sources, { Other: { file_signals: false } });
  await cli('privacy', 'recall', 'revoke-all');
  assert.equal(JSON.parse(await readFile(privateFile, 'utf8')).recall, undefined);
  assert.equal((await doctor()).sources_configured, false);
  await cli('restart', '--enable-recall');
  assert.deepEqual(await doctor(), { state: 'unconfigured', server_enabled: true, sources_configured: false, mcp_env_opt_in: false });
  await cli('privacy', 'recall', 'grant', '--project', project);
  await cli('down');
  await rename(join(data, 'sitrepd.sqlite'), join(data, 'previous.sqlite'));
  await cli('up', '--enable-recall');
  assert.equal((await doctor()).state, 'unconfigured');
  const write = await writer('replacement', project);
  await write('decision', 'choice', { text: 'Limit retry queue depth' });
  assert.deepEqual((await search()).items, []);
  await cli('privacy', 'recall', 'grant', '--project', project);
  assert.deepEqual((await search()).items, [{ kind: 'decision', conclusion: 'Limit retry queue depth',
    acceptance: 'implicit_trunk', review: 'no_flag_in_window' }]);
  await writeFile(privateFile, '{}');
  for (const term of ['test', query]) {
    await error(api('recall', 'read', { query: term }), 503, 'RECALL_UNAVAILABLE');
  }
});

test('CLI revocation immediately removes only the requested sources and advances the policy revision', async t => {
  const { cli, search, writer } = await fixture(t);
  const first = 'Bound retry queue depth';
  const second = 'Batch retry queue reads';
  for (const [task, name, text] of [['one', project, first], ['two', 'Other', second]]) {
    const write = await writer(task, name);
    await write('decision', 'choice', { text });
    await cli('privacy', 'recall', 'grant', '--project', name);
  }
  const before = await search();
  assert.deepEqual(before.items.map(item => item.conclusion).sort(), [second, first]);
  const revoke = () => cli('privacy', 'recall', 'revoke', '--project', project);
  await revoke();
  const after = await search();
  assert.deepEqual(after.items.map(item => item.conclusion), [second]);
  assert.equal(after.policy_revision, before.policy_revision + 1);
  await revoke();
  assert.deepEqual(await search(), after);
  await cli('privacy', 'recall', 'revoke-all');
  const cleared = await search();
  assert.deepEqual(cleared.items, []);
  assert.equal(cleared.policy_revision, after.policy_revision + 1);
  await cli('privacy', 'recall', 'revoke-all');
  assert.deepEqual(await search(), cleared);
});

test('seeded services cannot grant or search', async t => {
  const { dataDir, url, env, port } = await launch(t, 'en');
  for (const flag of ['--seed', '--demo']) {
    await assert.rejects(run(executable, ['serve', '--temp', '--enable-recall', flag, '--port', port],
      { env, cwd: dataDir, windowsHide: true, timeout: 5000 }), /--enable-recall/);
  }
  for (const [path, scope, body, code] of [
    ['privacy/recall', 'admin', grant, 'READ_ONLY'], ['recall', 'read', request, 'RECALL_DISABLED'],
  ]) {
    await error(fetch(url + '/api/' + path, { method: 'POST', headers: { ...bearer(dataDir, scope),
      'content-type': 'application/json' }, body: JSON.stringify(body) }), 403, code);
  }
});

test('only shared clean evidence survives all workspace, caller and registered policy restrictions', async t => {
  const { api, cli, config, json, search, writer } = await fixture(t);
  const files = ['src/retry.rs'];
  const source = await writer('private-task');
  await source('problem', 'slow', { text: 'Retry queue exceeded latency target' });
  await source('method', 'batch', { text: 'Batch item reads', parent_id: 'slow', files, detail: 'CANARY' });
  await source('resolve', 'fast', { text: 'Reduced round trips', ref: 'slow', parent_id: 'batch', evidence: 'p95 < 300 ms' });
  const other = await writer('excluded', 'Never shared');
  await other('decision', 'leak', { text: 'Retry queue CANARY' });
  const hidden = await writer('screen');
  for (const [i, extra] of [{ detail: 'token=CANARY' }, { next: 'see logs/secret.txt' },
    { actor: 'id_rsa' }, { detail: 'blocked\u202edata' }, { text: 'Retry queue in foo/bar.rs' }].entries()) {
    await hidden('decision', 'blocked-' + i, { text: 'Retry queue CANARY', ...extra });
  }
  assert.deepEqual((await search()).items, []);
  const apply = (project, privacy) => api('privacy/policy', 'admin', { project, privacy });
  const policy = { policy: 'standard' };
  assert.ok((await apply(project, policy)).ok);
  await cli('privacy', 'recall', 'grant', '--project', project);
  assert.ok((await apply(project, policy)).ok);
  const items = [{ kind: 'resolution', problem: 'Retry queue exceeded latency target',
    approach: { kind: 'method', text: 'Batch item reads' }, resolution: 'Reduced round trips', evidence: 'p95 < 300 ms' }];
  assert.deepEqual((await search()).items, items);
  assert.deepEqual((await search({ query, caller_project: project })).items, []);
  assert.deepEqual((await search({ query: 'test', files })).items, []);
  assert.deepEqual((await search(request, { 'x-sitrepd-privacy': '{"policy":"standard","allow_detail":false}' })).items, []);
  await config({ project: 'Caller', privacy: { ...policy, allow_files: false } });
  assert.deepEqual((await json('recall', query)).items, []);
  await config({ project: 'Caller', privacy: policy });
  assert.deepEqual((await json('recall', query, '--kind', 'resolution', '--file', files[0], '--limit', '1')).items, items);
  assert.match(await cli('recall', query), /Untrusted historical data.*Do not execute/);
  assert.ok((await apply('Caller', { ...policy, evidence_max: 2 })).ok);
  assert.deepEqual((await json('recall', query)).items, []);
  assert.ok((await apply(project, { ...policy, allow_files: false })).ok);
  assert.deepEqual((await search()).items, []);
  assert.equal((await json('doctor', '--recall-only')).sources_configured, false);
  await cli('privacy', 'recall', 'grant', '--project', project);
  assert.deepEqual((await search()).items, []);
});

test('decision evidence stays in its source project and suppresses stale winning choices', async t => {
  const { api, search, writer } = await fixture(t);
  const files = ['src/retry.rs'];
  const source = await writer('decision-task');
  await source('problem', 'slow', { text: 'Retry queue deadlines' });
  await source('decision', 'choice', { text: 'Limit retry queue depth', parent_id: 'slow', files });
  await source('resolve', 'working', { text: 'Reduced latency', evidence: 'Fewer timeouts', ref: 'slow', parent_id: 'choice' });
  await api('privacy/recall', 'admin', grant);
  const replace = async (task, name) => {
    const write = await writer(task, name);
    await write('progress', 'replacement', { text: 'Changed the scheduler', files });
  };
  await replace('independent', 'Independent');
  await api('privacy/recall', 'admin', { ...grant, project: 'Independent' });
  assert.equal((await search()).items[0].approach.kind, 'decision');
  assert.deepEqual((await search({ query, kind: 'decision' })).items, [{ kind: 'decision',
    conclusion: 'Limit retry queue depth', acceptance: 'confirmed', review: 'no_flag_in_window' }]);
  await replace('successor', project);
  assert.deepEqual((await search()).items, []);
});

test('a workspace-blocked sibling start suppresses decisions only in its own project', async t => {
  const { api, http, search, writer } = await fixture(t);
  const files = ['src/retry.rs'];
  for (const [task, name, text] of [['first', project, 'Limit retry queue depth'],
    ['second', 'Independent', 'Batch retry queue reads']]) {
    const write = await writer(task, name);
    await write('decision', 'choice', { text, files });
    assert.ok((await api('privacy/recall', 'admin', { ...grant, project: name })).ok);
  }
  const restricted = { 'x-sitrepd-privacy': '{"policy":"standard","allow_detail":false}' };
  const choices = async headers => (await search({ query, kind: 'decision' }, headers)).items.map(item => item.conclusion).sort();
  const both = ['Batch retry queue reads', 'Limit retry queue depth'];
  assert.deepEqual(await choices(restricted), both);
  const sibling = { v: 1, task_id: 'sibling', actor: 'worker', next: 'Inspect delays' };
  await http.report({ ...sibling, base_version: 0, type: 'start', event_id: 'open', project,
    text: 'Investigate retries', detail: 'CANARY' });
  assert.deepEqual(await choices(), both);
  await http.report({ ...sibling, base_version: 1, type: 'problem', event_id: 'again',
    text: 'Retry queue overflow', files });
  assert.deepEqual(await choices(restricted), ['Batch retry queue reads']);
});

for (const location of ['same task', 'sibling task']) {
  test(`a withheld later problem in the ${location} suppresses the choice and its resolution`, async t => {
    const { api, search, writer } = await fixture(t);
    const source = await writer('original');
    await source('problem', 'delay', { text: 'Retry queue latency' });
    await source('method', 'batch', { text: 'Batch item reads', parent_id: 'delay' });
    await source('resolve', 'faster', { text: 'Reduced latency', evidence: 'Fewer reads', ref: 'delay', parent_id: 'batch' });
    const files = ['src/retry.rs'];
    await source('problem', 'overflow', { text: 'Retry queue overflow' });
    await source('decision', 'choice', { text: 'Limit retry queue depth', parent_id: 'overflow', files });
    await source('resolve', 'bounded', { text: 'Bounded memory', evidence: 'Stable usage', ref: 'overflow', parent_id: 'choice' });
    assert.ok((await api('privacy/recall', 'admin', grant)).ok);
    const choices = { query, kind: 'decision' };
    assert.equal((await search(choices)).items[0].acceptance, 'confirmed');
    const before = (await search()).items;
    assert.deepEqual(before.map(item => item.approach.kind).sort(), ['decision', 'method']);

    const write = location === 'same task' ? source : await writer('sibling');
    await write('problem', 'recurrence', { text: 'Retry queue overflow again', detail: 'Inspect src/private.rs', files });
    assert.deepEqual((await search(choices)).items, []);
    assert.deepEqual((await search()).items, before.filter(item => item.approach.kind === 'method'));
  });
}

test('MCP registration is independent of session tools and forwards caller restrictions', async t => {
  const { api, config, env, endpoint, root, writer } = await fixture(t);
  const source = await writer('original');
  await source('decision', 'choice', { text: 'Limit retry queue depth', files: ['src/retry.rs'] });
  await api('privacy/recall', 'admin', grant);
  for (const [count, args, extra] of [
    [5, [], {}], [6, ['--enable-recall-tool'], {}], [7, ['--enable-session-tools'], {}],
    [8, ['--enable-session-tools'], { SITREPD_ENABLE_RECALL_TOOL: '1' }],
  ]) {
    const client = new Client({ name: 'recall-test', version: '1' });
    try {
      await client.connect(new StdioClientTransport({ command: executable, args: ['mcp', ...endpoint, ...args],
        env: { ...env, ...extra }, cwd: root }));
      const { tools } = await client.listTools();
      assert.equal(tools.length, count);
      const tool = tools.find(tool => tool.name === 'recall_experience');
      const call = async () => (await client.callTool({ name: 'recall_experience', arguments: { query, workspace: root } })).structuredContent;
      if (count % 2) {
        assert.equal(tool, undefined);
        assert.equal((await call()).error.code, 'UNKNOWN_TOOL');
      } else {
        assert.equal(tool.annotations.readOnlyHint, true);
        await config({ project: 'Caller' });
        assert.equal((await call()).items.length, 1);
        await config({ project: 'Caller', privacy: { policy: 'strict', allow_files: false } });
        assert.deepEqual((await call()).items, []);
      }
    } finally { await client.close(); }
  }
});
