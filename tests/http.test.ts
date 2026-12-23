import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { Agent, request, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { startService, readToken, scopes, type Scope } from './backend.js';

const first = {
  v: 1, task_id: 'http:demo', event_id: 'e1', base_version: 0, actor: 'test',
  type: 'start', text: '模拟 HTTP 验收', next: '检查本机数据',
};
const endpoint = '/api/tasks/http%3Ademo';
type Options = {
  agent?: Agent;
  headers?: Record<string, string | string[] | undefined>;
  body?: string | Buffer | Buffer[];
  auth?: 'missing' | 'wrong' | Scope;
};

async function serviceFor(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), 'sitrepd-http-'));
  const service = await startService({ port: 0, dataDir });
  t.after(async () => {
    await service.close();
    await rm(dataDir, { recursive: true });
  });
  const { port } = service;
  const token = readToken(dataDir, 'report');
  const wrong = (token[0] === '0' ? '1' : '0') + token.slice(1);

  // Use node:http so tests can set the actual Host header and send chunked bodies.
  async function send(path: string, status = 200, { headers, body, auth, agent }: Options = {}) {
    const outgoing: Record<string, string> = {};
    if (body !== undefined) {
      outgoing['content-type'] = 'application/json; charset=utf-8';
      if (Array.isArray(body)) outgoing['transfer-encoding'] = 'chunked';
    }
    auth ??= body ? 'report' : path.startsWith('/api/tasks') ? 'read' : 'missing';
    if (auth !== 'missing') outgoing.authorization = 'Bearer ' + (auth === 'wrong' ? wrong : readToken(dataDir, auth));
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1', port, path, method: body === undefined ? 'GET' : 'POST',
        headers: { ...outgoing, ...headers }, agent: agent ?? false, timeout: 5000,
      }, resolve);
      req.on('error', () => reject(new Error('本机 HTTP 请求失败')));
      req.on('timeout', () => req.destroy());
      if (Array.isArray(body)) {
        for (const chunk of body) req.write(chunk);
        req.end();
      } else {
        req.end(body);
      }
    });
    const socket = response.socket;
    const content = await text(response);
    // Check before parsing, logging or comparing responses. Never print credentials.
    const leaked = [wrong, ...scopes.map(scope => readToken(dataDir, scope))]
      .some(value => content.includes(value) || response.rawHeaders.join(' ').includes(value));
    assert.equal(leaked, false, '响应泄露服务凭据');
    assert.equal(response.statusCode, status, path);
    assert.equal(response.headers['access-control-allow-origin'], undefined);
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers['referrer-policy'], 'no-referrer');
    assert.equal(response.headers['cross-origin-resource-policy'], 'same-origin');
    assert.equal(response.headers['content-security-policy'],
      "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    return { content, headers: response.headers, socket };
  }
  async function json(path: string, status = 200, options: Options = {}) {
    const reply = await send(path, status, options);
    assert.match(reply.headers['content-type'] ?? '', /^application\/json/);
    return JSON.parse(reply.content);
  }
  async function denied(status: number, code: string, options: Options) {
    const result = await json('/api/events', status, options);
    assert.equal(result.error.code, code);
  }
  const rejectAccidentalSecret = async () => {
    for (const scope of scopes) {
      const key = readToken(dataDir, scope);
      for (const fields of [{ text: '模拟误附服务凭据 ' + key }, { detail: key }, { files: ['src/a', 'x/' + key] },
        { unknown: [{ [key]: 'nested' }] }]) {
        await denied(400, 'SECRET_DETECTED', { body: JSON.stringify({ ...first, ...fields }) });
      }
    }
  };
  return { port, pid: service.pid, dataDir, send, json, denied, rejectAccidentalSecret };
}

test('仅监听指定回环地址，限制 Host、Origin 与浏览器读写范围', async t => {
  const { port, pid, json, denied, rejectAccidentalSecret } = await serviceFor(t);
  if (process.platform === 'darwin') {
    // macOS lo0 need not have a second IPv4 alias. Inspect only this fixture's
    // listener: refusal on ::1 alone cannot rule out an IPv4 wildcard bind.
    const sockets = execFileSync('/usr/sbin/lsof', [
      '-nP', '-a', '-p', String(pid), '-iTCP:' + port, '-sTCP:LISTEN', '-Fn',
    ], { encoding: 'utf8', timeout: 5000 });
    assert.deepEqual(sockets.split(/\r?\n/).filter(line => line.startsWith('n')), ['n127.0.0.1:' + port]);
  } else {
    // A wildcard listener would answer at 127.0.0.2. No credentials in this probe.
    await assert.rejects(fetch(`http://127.0.0.2:${port}/`, { signal: AbortSignal.timeout(5000) }),
      (error: NodeJS.ErrnoException) => (error.cause as NodeJS.ErrnoException)?.code === 'ECONNREFUSED');
  }
  const origin = `http://127.0.0.1:${port}`;
  const host = `localhost:${port}`;
  await json('/api/tasks', 401, { auth: 'missing',
    headers: { host, origin: 'http://' + host, 'sec-fetch-site': 'same-origin' } });
  const body = JSON.stringify(first);
  for (const [headers, code] of [
    [{ host: 'example.invalid:' + port }, 'BAD_HOST'],
    [{ host: '127.0.0.1' }, 'BAD_HOST'],
    [{ origin: 'http://' + host }, 'BAD_ORIGIN'],
    [{ origin: 'null' }, 'BAD_ORIGIN'],
    [{ 'sec-fetch-site': 'cross-site' }, 'BAD_ORIGIN'],
    [{ 'sec-fetch-site': 'same-site' }, 'BAD_ORIGIN'],
  ] as const) {
    const read = await json('/api/tasks', 403, { headers });
    assert.equal(read.error.code, code);
    await denied(403, code === 'BAD_ORIGIN' ? 'READ_ONLY' : code, { body, headers });
  }
  await denied(403, 'READ_ONLY', { body, headers: { origin } });
  await denied(403, 'READ_ONLY', { body, headers: { 'sec-fetch-site': 'same-origin' } });
  await denied(403, 'READ_ONLY', { body, headers: { 'sec-fetch-site': 'none' } });
  await denied(401, 'UNAUTHORIZED', { body, auth: 'missing' });
  await denied(401, 'UNAUTHORIZED', { body, auth: 'wrong' });
  await rejectAccidentalSecret();
  assert.deepEqual((await json('/api/tasks')).tasks, []);
  assert.equal((await json('/api/events', 200, { body })).seq, 1);
});

test('画布入口与各前端模块保留同源限制，网页无法获取凭据、SQLite 文件或服务端模块', async t => {
  const { send } = await serviceFor(t);
  const scripts = (await readdir('web')).filter(name => name.endsWith('.ts') && !name.endsWith('.d.ts'))
    .map(name => '/' + name.replace(/\.ts$/, '.js'));
  assert.ok(scripts.includes('/app.js'));
  for (const path of ['/', '/style.css', '/project.css', ...scripts]) {
    const page = await send(path);
    assert.ok(page.content.length > 0);
    if (path.endsWith('.js')) assert.match(String(page.headers['content-type']), /^text\/javascript/);
    if (path.endsWith('.css')) assert.match(String(page.headers['content-type']), /^text\/css/);
    assert.equal(page.headers['cross-origin-resource-policy'], 'same-origin');
    assert.match(String(page.headers['content-security-policy']), /default-src 'self'/);
  }
  for (const path of [
    '/write.token', '/read.token', '/report.token', '/admin.token', '/privacy.json',
    '/sitrepd.sqlite', '/sitrepd.sqlite-wal', '/sitrepd.sqlite-shm',
    '/src/config.js', '/server.js', '/package.json', '/../write.token',
  ]) await send(path, 404);
});

test('pending and revocation drain bounded bodies for HTTP connection reuse', async t => {
  const { send } = await serviceFor(t);
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const post = (path: string, body: Options['body'], status = 200) =>
    send('/api/web-auth/' + path, status, { auth: 'admin', agent, body });
  const first = await post('pending', '{}');
  const second = await post('revoke-all', [Buffer.from('{}')]);
  const last = await post('pending', '');
  assert.ok(first.socket && first.socket === second.socket && second.socket === last.socket);
  await post('pending', ' '.repeat(16385), 413);
  await post('revoke-all', [Buffer.alloc(16385)], 413);
});

const adminPosts = ['/api/shutdown', '/api/web-auth/approve', '/api/web-auth/pending',
  '/api/web-auth/revoke-all', '/api/privacy/policy'];

test('public health is minimal, server proofs are scope-bound, and credentials are disjoint', async t => {
  const { dataDir, port, json } = await serviceFor(t);
  const visible = await json('/api/health');
  const full = await json('/api/health/full', 200, { auth: 'read' });
  assert.deepEqual(visible, {
    ok: true, auth_v: 2, read_auth: true, demo: false, version: full.version, build: full.build,
  });
  assert.deepEqual(await json('/api/health/full', 200, { auth: 'admin' }), full);
  assert.partialDeepStrictEqual(full, { ...visible, data_dir: dataDir, port, privacy_policy: 'standard' });
  const nonce = randomBytes(16).toString('hex');
  for (const scope of scopes) {
    const response = await json(`/api/auth/proof?scope=${scope}&nonce=${nonce}`);
    const expected = createHmac('sha256', readToken(dataDir, scope))
      .update(`sitrepd-v2-proof:${scope}:${nonce}:${port}`).digest('hex');
    assert.ok(response.proof === expected, scope);
  }
  for (const query of [`scope=write&nonce=${nonce}`, 'scope=read&nonce=xyz',
    `scope=read&nonce=${nonce}&nonce=${nonce}`, `scope=read&scope=admin&nonce=${nonce}`]) {
    await json('/api/auth/proof?' + query, 400);
  }
  const header = 'Bearer ' + readToken(dataDir, 'read');
  await json('/api/tasks', 401, { headers: { authorization: [header, header] } });
  for (const path of ['/api/tasks', endpoint, '/api/health/full', '/api/events', ...adminPosts]) {
    const read = path.startsWith('/api/tasks');
    const body = read || path === '/api/health/full' ? undefined : '{}';
    for (const auth of ['missing', 'wrong', ...scopes] as const) {
      if (auth === 'missing' || auth === 'wrong') {
        const error = (await json(path, 401, { auth, body })).error;
        assert.equal(error.code, read && auth === 'missing' ? 'READ_AUTH_REQUIRED' : 'UNAUTHORIZED');
      } else {
        if (auth === (read ? 'read' : path === '/api/events' ? 'report' : 'admin')) continue;
        if (path === '/api/health/full' && auth === 'read') continue;
        assert.equal((await json(path, 403, { auth, body })).error.code, 'FORBIDDEN');
      }
    }
    if (body) {
      for (const headers of [{ origin: 'http://127.0.0.1:' + port }, { 'sec-fetch-site': 'same-origin' }] as const) {
        const error: { code: string } = (await json(path, 403, {
          auth: path === '/api/events' ? 'report' : 'admin', body, headers,
        })).error;
        assert.equal(error.code, 'READ_ONLY');
      }
    }
  }
});

test('project reminders require read scope, an exact version and a committed problem', async t => {
  const { json, send } = await serviceFor(t);
  const path = '/api/reminders/http%3Ademo';
  const read = { auth: 'read' } as const;
  const query = path + '?version=1';
  for (const auth of ['missing', 'wrong', 'admin', 'report'] as const) {
    await send(query, auth === 'missing' || auth === 'wrong' ? 401 : 403, { auth });
  }
  await send(query, 403, { headers: { origin: 'https://example.org' } });
  assert.equal((await json(query, 404, read)).error.code, 'TASK_NOT_FOUND');
  await json('/api/events', 200, { body: JSON.stringify(first) });
  for (const suffix of ['', '?version=0', '?version=+1', '?version=9007199254740992', '?version=1&project=wrong',
    '?version=1&version=1', '?version=1&problem_seq=1', '?version=1&problem_seq=2',
    '?version=1&problem_seq=0', '?version=1&problem_seq=1&problem_seq=1']) {
    assert.equal((await json(path + suffix, 400, read)).error.code, 'INVALID_QUERY');
  }
  const stale = await json(path + '?version=2', 409, read);
  assert.equal(stale.error.version, 1);
  assert.equal(stale.error.code, 'VERSION_CONFLICT');
  assert.deepEqual((await json(query, 200, read)).items, []);
});

test('reminder disclosure screens entire routes and query fields without changing history', async t => {
  const { dataDir, json, send } = await serviceFor(t);
  const read = { auth: 'read' } as const;
  const project = 'Queries';
  const writer = (task_id: string) => {
    let version = 0;
    return (type: string, extra: object) => json('/api/events', 200, { body: JSON.stringify({
      ...first, task_id, base_version: version++, event_id: 'item-' + version, text: 'retry queue', type, ...extra,
    }) });
  };
  const path = '/api/reminders/http%3Ademo?version=3';
  const focus = path + '&problem_seq=2';
  const hint = (privacy: object) => ({ ...read, headers: { 'x-sitrepd-privacy': JSON.stringify(privacy) } });
  const target = writer(first.task_id);
  await target('start', { project, text: 'unrelated' });
  await target('problem', { files: ['src/cache.rs'] });
  await target('problem', { detail: 'private /home/person' });
  for (const [i, name] of ['queries', 'Queries ', 'Queries\0other', 'Other', undefined].entries()) {
    const add = writer('other-' + i);
    await add('start', { project: name });
    await add('decision', { outcome: 'dropped', text: 'retry queue cross-project' });
  }
  for (const [i, extra] of [{ actor: 'pass\u202eword=x' }, { next: '/tmp/private' },
    { detail: 'report.token' }, { subtopic: 'token=hidden' }, { detail: '😀x' }].entries()) {
    const add = writer('history-' + i);
    await add('start', { project });
    await add('problem', {});
    await add('method', { parent_id: 'item-2', ...extra });
    await add('progress', { parent_id: 'item-3', outcome: 'dropped', text: 'discarded ' + i });
  }
  const before = await json(endpoint);
  const reply = await send(focus, 200, read);
  assert.ok(Buffer.byteLength(reply.content) <= 16_384);
  const result = JSON.parse(reply.content);
  assert.equal(result.trust, 'untrusted_historical_data');
  assert.equal(result.problem_seq, 2);
  assert.equal(result.policy_revision, 0);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].source_task_id, 'history-4');
  assert.deepEqual(result.items[0].matched_by, ['terms']);
  assert.doesNotMatch(reply.content, /score|candidate|private|cross-project|src\/cache/);
  assert.deepEqual((await json(path + '&problem_seq=3', 200, read)).items, []);
  assert.deepEqual((await json(path, 200, hint({ policy: 'minimal', allow_files: false }))).items, []);
  assert.deepEqual((await json(focus, 200, hint({ policy: 'strict', detail_max: 2 }))).items, []);
  assert.equal((await json(focus, 200, hint({ policy: 'strict', detail_max: 3 }))).items.length, 1);
  await send(focus, 400, hint({ policy: 'unknown' }));
  const file = join(dataDir, 'privacy.json');
  const original = await readFile(file);
  for (const value of ['{', JSON.stringify({ floor: 'strict', projects: {} }), undefined]) {
    if (value === undefined) await rm(file);
    else await writeFile(file, value);
    assert.deepEqual((await json(focus, 200, read)).items, []);
    assert.equal((await send('/api/tasks')).headers['x-sitrepd-policy-revision'], undefined);
    if (value === undefined) await assert.rejects(readFile(file), { code: 'ENOENT' });
    else assert.equal(await readFile(file, 'utf8'), value);
  }
  await writeFile(file, original, { mode: 0o600 });
  await json('/api/privacy/policy', 200, { auth: 'admin', body: JSON.stringify({
    project, privacy: { policy: 'minimal', allow_detail: false },
  }) });
  assert.equal((await send('/api/tasks')).headers['x-sitrepd-policy-revision'], '1');
  const tightened = await json(focus, 200, hint({ policy: 'minimal', allow_detail: true }));
  assert.equal(tightened.policy_revision, 1);
  assert.deepEqual(tightened.items, []);
  assert.deepEqual(await json(endpoint), before);
});

test('Web pairing requires exact browser headers, local read delegation and rotated cookie + tab proof', async t => {
  const { dataDir, port, send, json } = await serviceFor(t);
  const origin = 'http://127.0.0.1:' + port;
  const browser = { origin, 'sec-fetch-site': 'same-origin', 'x-sitrepd-web-auth': '1' };
  const web = (headers: Options['headers']): Options => ({ auth: 'missing', body: '{}', headers });
  const start = '/api/web-auth/start', poll = '/api/web-auth/poll', approve = '/api/web-auth/approve';
  for (const [key, value] of Object.entries(browser)) {
    const missing: Record<string, string> = { ...browser };
    delete missing[key];
    await send(start, 403, web(missing));
    await send(start, key === 'x-sitrepd-web-auth' ? 401 : 403, web({ ...browser, [key]: [value, value] }));
  }
  await send(start, 415, web({ ...browser, 'content-type': 'text/plain' }));
  const firstReply = await send(start, 200, web(browser));
  const { code, tab_proof, expires_in } = JSON.parse(firstReply.content);
  assert.match(code, /^[0-9A-HJKMNP-TV-Z]{3}-[0-9A-HJKMNP-TV-Z]{3}$/);
  assert.ok(/^[a-f0-9]{64}$/.test(tab_proof));
  assert.equal(expires_in, 120);
  const cookie = (reply: typeof firstReply, name: string, path: string, seconds: number) => {
    const header = reply.headers['set-cookie']?.find(value => value.startsWith(name + '='));
    assert.ok(header);
    const [value, ...attributes] = header.split(/;\s*/);
    assert.deepEqual(attributes.sort(), ['HttpOnly', 'SameSite=Strict', 'Path=' + path, 'Max-Age=' + seconds].sort());
    if (seconds) assert.ok(/=[a-f0-9]{64}$/.test(value));
    return value;
  };
  const pairName = 'sitrepd_pair_' + port, readName = 'sitrepd_ro_' + port;
  const pending = { cookie: cookie(firstReply, pairName, '/api/web-auth', 120), 'x-sitrepd-tab': tab_proof };
  await send(poll, 401, web({ ...browser, cookie: pending.cookie }));
  await send(poll, 401, web({ ...browser, 'x-sitrepd-tab': tab_proof }));
  assert.deepEqual(await json(poll, 200, web({ ...browser, ...pending })), { status: 'pending' });
  const admin: Options = { auth: 'admin', body: JSON.stringify({ code }) };
  await send(approve, 403, admin);
  await send(approve, 403, { ...admin, headers: { 'x-sitrepd-read-proof': '0'.repeat(64) } });
  const pendingList = await json('/api/web-auth/pending', 200, { auth: 'admin', body: '{}' });
  assert.deepEqual(pendingList, { codes: [code] });
  const proof = createHmac('sha256', readToken(dataDir, 'read')).update(`sitrepd-v2-approve:${code}:${port}`).digest('hex');
  await send(approve, 200, { ...admin, headers: { 'x-sitrepd-read-proof': proof } });
  const approved = await send(poll, 200, web({ ...browser, ...pending }));
  await send(poll, 401, web({ ...browser, ...pending }));
  cookie(approved, pairName, '/api/web-auth', 0);
  const session = JSON.parse(approved.content);
  assert.equal(session.status, 'approved');
  assert.equal(session.expires_in, 43200);
  assert.ok(/^[a-f0-9]{64}$/.test(session.tab_proof) && session.tab_proof !== tab_proof);
  const active = { cookie: cookie(approved, readName, '/api', 43200), 'x-sitrepd-tab': session.tab_proof };
  assert.ok(active.cookie.split('=')[1] !== pending.cookie.split('=')[1]);
  await json('/api/events', 200, { body: JSON.stringify(first) });
  for (const path of ['/api/tasks', endpoint, '/api/reminders/http%3Ademo?version=1']) {
    for (const headers of [{ cookie: active.cookie }, { 'x-sitrepd-tab': session.tab_proof },
      { ...active, 'x-sitrepd-tab': tab_proof }]) {
      await send(path, 401, { auth: 'missing', headers });
    }
    await send(path, 401, { auth: 'read', headers: active });
    await send(path, 200, { auth: 'missing', headers: active });
  }
  await send('/api/health/full', 401, { auth: 'missing', headers: active });
  await send('/api/events', 403, web({ ...browser, ...active }));
  await send('/api/web-auth/logout', 401, web({ ...browser, cookie: active.cookie }));
  cookie(await send('/api/web-auth/logout', 200, web({ ...browser, ...active })), readName, '/api', 0);
  await send('/api/tasks', 401, { auth: 'missing', headers: active });
});

test('pairing bounds pending codes and failed approvals, and revocation clears pending grants', async t => {
  const { port, json } = await serviceFor(t);
  const options: Options = { auth: 'missing', body: '{}',
    headers: { origin: 'http://127.0.0.1:' + port, 'sec-fetch-site': 'same-origin', 'x-sitrepd-web-auth': '1' } };
  const codes = new Set<string>();
  for (let i = 0; i < 16; ++i) codes.add((await json('/api/web-auth/start', 200, options)).code);
  assert.equal(codes.size, 16);
  await json('/api/web-auth/start', 429, options);
  const admin: Options = { auth: 'admin', body: '{}' };
  await json('/api/web-auth/revoke-all', 200, admin);
  assert.deepEqual((await json('/api/web-auth/pending', 200, admin)).codes, []);
  for (let i = 0; i < 8; ++i) await json('/api/web-auth/approve', 400, admin);
  await json('/api/web-auth/approve', 429, admin);
});

test('类型、白名单、UTF-8、定长或分块超限均被拒绝，历史和版本保持不变', async t => {
  const { json, denied } = await serviceFor(t);
  await json('/api/events', 200, { body: JSON.stringify(first) });
  const before = await json(endpoint);
  const next = { ...first, type: 'progress', base_version: 1, event_id: 'e2', text: '新增成果' };
  const body = JSON.stringify(next);
  await denied(415, 'CONTENT_TYPE', { body, headers: { 'content-type': 'text/plain' } });
  await denied(400, 'INVALID_JSON', { body: '{' });
  for (const text of ['\uD800', '\uDC00']) {
    await denied(400, 'INVALID_JSON', { body: JSON.stringify({ text }) });
  }
  const invalid = Buffer.from(JSON.stringify({ ...next, text: '~' }));
  invalid[invalid.indexOf('~')] = 0xff;
  await denied(400, 'INVALID_JSON', { body: invalid });
  await denied(400, 'UNSUPPORTED_VERSION', { body: JSON.stringify({ ...next, v: 2 }) });
  for (const change of [
    { type: 'unknown' }, { base_version: '1' }, { text: ' ' }, { text: '字'.repeat(1001) },
    { next: null }, { ref: 'e1' }, { evidence: '无' }, { result: 'done' }, { other: true },
  ]) await denied(400, 'INVALID_EVENT', { body: JSON.stringify({ ...next, ...change }) });

  // Valid JSON plus ASCII padding isolates the byte limit from text-length validation.
  const atLimit = Buffer.from(body + ' '.repeat(16_384 - Buffer.byteLength(body)));
  const oversized = Buffer.concat([atLimit, Buffer.from(' ')]);
  await denied(413, 'PAYLOAD_TOO_LARGE', { body: oversized });
  await denied(413, 'PAYLOAD_TOO_LARGE', { body: [oversized.subarray(0, 8192), oversized.subarray(8192)] });
  assert.deepEqual(await json(endpoint), before);
  assert.equal((await json('/api/events', 200, { body: atLimit })).seq, 2);
});

test('after_seq 只筛选历史，非法游标不会修改状态，文本和证据保持原文', async t => {
  const { json } = await serviceFor(t);
  const finish = {
    ...first, type: 'finish', result: 'done', next: undefined, base_version: 1, event_id: 'e2',
    text: '<strong>完成</strong>', evidence: '<b>模拟</b> /missing/sitrepd/demo.txt',
  };
  for (const event of [first, finish]) await json('/api/events', 200, { body: JSON.stringify(event) });
  const complete = await json(endpoint);
  assert.equal(complete.events.length, 2);
  assert.equal(complete.events[1].text, finish.text);
  assert.equal(complete.events[1].evidence, finish.evidence);
  for (const seq of [0, 1, 2]) {
    const delta = await json(endpoint + '?after_seq=' + seq);
    assert.deepEqual(delta, { ...complete, events: complete.events.slice(seq) });
  }
  for (const query of ['after_seq=-1', 'after_seq=0.1', 'after_seq=', 'after_seq=9007199254740992',
    'after_seq=0&after_seq=1', 'unexpected=1']) {
    assert.equal((await json(endpoint + '?' + query, 400)).error.code, 'INVALID_QUERY');
  }
  assert.deepEqual(await json(endpoint), complete);
});

test('HTTP 项目任务树校验父任务，列表提供阶段、故障计数与终态简短证据', async t => {
  const { json, denied } = await serviceFor(t);
  const post = (event: unknown) => json('/api/events', 200, { body: JSON.stringify(event) });
  const list = async () => (await json('/api/tasks')).tasks;
  const project = '帮助中心重构';
  const parent_task = 'base';
  const child = { ...first, project, parent_task, subtopic: '迁移准备' };
  await denied(409, 'INVALID_PARENT_TASK', { body: JSON.stringify(child) });
  await post({ ...first, project, task_id: parent_task });
  await denied(409, 'INVALID_PARENT_TASK', { body: JSON.stringify({ ...child, project: '另一个项目' }) });
  assert.equal((await list()).length, 1);
  await post(child);
  await post({ ...first, type: 'problem', event_id: 'p', base_version: 1, subtopic: '检查链接', next: '排查' });
  const summary = async () => (await list()).find((row: { task_id: string }) => row.task_id === first.task_id);
  const running = await summary();
  assert.partialDeepStrictEqual(running, {
    project, parent_task, stage_count: 2, open_problems: 1, closed_problems: 0, next: '排查', version: 2,
  });
  for (const key of ['last_event', 'last_stage', 'pending_ask', 'evidence']) assert.ok(!(key in running));
  await post({ ...first, type: 'resolve', event_id: 'r', base_version: 2, ref: 'p', evidence: '已修复' });
  const evidence = '🟢'.repeat(121);
  await post({ ...first, type: 'finish', event_id: 'f', base_version: 3, result: 'done', next: undefined,
    subtopic: '检查链接', evidence });
  assert.partialDeepStrictEqual(await summary(), {
    project, parent_task, stage_count: 2, open_problems: 0, closed_problems: 1, status: 'done', next: null,
    evidence: '🟢'.repeat(119) + '…',
  });
  const task = await json(endpoint + '?after_seq=4');
  assert.deepEqual(task.open_problems, []);
  assert.equal(task.last_event.evidence, evidence);
});

test('HTTP 验证阶段、子任务、分支结局与同任务父节点，错误码和状态不因重试改变', async t => {
  const { json, denied } = await serviceFor(t);
  const post = (event: unknown) => json('/api/events', 200, { body: JSON.stringify(event) });
  await denied(400, 'INVALID_EVENT', { body: JSON.stringify({ ...first, parent_id: 'e1' }) });
  await denied(400, 'INVALID_EVENT', { body: JSON.stringify({ ...first, subagent: '链接检查' }) });
  await denied(400, 'INVALID_EVENT', { body: JSON.stringify({ ...first, outcome: 'adopted' }) });
  await post({ ...first, session: 's1' });
  await post({ ...first, task_id: 'other', event_id: 'foreign' });
  const child = {
    ...first, type: 'decision', base_version: 1, event_id: 'e2', session: 's2', parent_id: 'e1',
    subtopic: '并行验收与发布', subagent: '链接检查', outcome: 'adopted',
  };
  const original = await json(endpoint);
  for (const parent_id of ['missing', 'foreign', 'e2']) {
    await denied(409, 'INVALID_PARENT_ID', { body: JSON.stringify({ ...child, parent_id }) });
  }
  for (const invalid of [
    { session: '' }, { parent_id: 'e/1' }, { parent: 'e1' },
    { subtopic: ' ' }, { subagent: '超'.repeat(65) }, { outcome: 'done' },
  ]) {
    await denied(400, 'INVALID_EVENT', { body: JSON.stringify({ ...child, ...invalid }) });
  }
  assert.deepEqual(await json(endpoint), original);
  const ack = await post(child);
  assert.equal(ack.seq, 2);
  assert.deepEqual(await post(child), { ...ack, duplicate: true });
  for (const change of [
    { session: 's1' }, { parent_id: 'foreign' }, { subtopic: '审阅' }, { subagent: '图片核验' }, { outcome: 'dropped' },
  ]) {
    await denied(409, 'EVENT_ID_CONFLICT', { body: JSON.stringify({ ...child, ...change }) });
  }
  const delta = await json(endpoint + '?after_seq=1');
  assert.equal(delta.version, 2);
  assert.equal(delta.events.length, 1);
  assert.partialDeepStrictEqual(delta.last_event, child);
  assert.deepEqual(delta.events[0], delta.last_event);
});

test('HTTP 子代理不能结案、提问或回答，主任务和历史保持不变', async t => {
  const { json, denied } = await serviceFor(t);
  const post = (event: unknown) => json('/api/events', 200, { body: JSON.stringify(event) });
  const reject = async (event: object) => {
    const before = await json(endpoint);
    await denied(403, 'SUBAGENT_FORBIDDEN', { body: JSON.stringify({ ...event, subagent: 'worker' }) });
    assert.deepEqual(await json(endpoint), before);
  };
  await post(first);
  const ask = { ...first, type: 'ask', event_id: 'e2', base_version: 1 };
  await reject(ask);
  await reject({ ...ask, type: 'finish', next: undefined, result: 'done', evidence: '已验证' });
  await post(ask);
  await reject({ ...first, type: 'answer', event_id: 'e3', base_version: 2, ref: 'e2' });
});

test('HTTP 保留未使用扩展字段的旧版八条事件', async t => {
  const { json } = await serviceFor(t);
  const lines = (await readFile('tests/fixtures/legacy.ndjson', 'utf8')).trim().split(/\r?\n/);
  for (const body of lines) await json('/api/events', 200, { body });
  const state = await json('/api/tasks/docs-legacy');
  assert.equal(state.version, 8);
  assert.equal(state.status, 'done');
  assert.equal(state.stage_count, 1);
  assert.deepEqual(state.problem_counts, { open: 0, closed: 1 });
  assert.ok(!('project' in state) && !('parent_task' in state));
  assert.deepEqual(state.events.map(({ seq, received_at, ...event }: Record<string, unknown>) => event),
    lines.map(line => JSON.parse(line)));
});
