import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { chmod, link, readFile, readdir, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { pairCommand } from '../web/pairing.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  TestClient, executable, freePort, getHealth, privateTempDir, relayProof, startService, stopDaemon,
} from './backend.js';

const first = { v: 1, type: 'start', task_id: 'private', event_id: 'start', base_version: 0,
  actor: 'tester', text: 'Private task', next: 'Check protection' };

async function sandbox(t: TestContext) {
  const dataDir = await realpath(privateTempDir());
  const port = await freePort();
  const endpoint = { port, dataDir };
  const args = ['--port', String(port), '--data-dir', dataDir];
  const cli = (...argv: string[]) => promisify(execFile)(executable, [...argv, ...args], {
    cwd: dataDir, timeout: 15000, windowsHide: true,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dataDir, USERPROFILE: dataDir },
  });
  const server = createServer();
  const listen = async (handler: RequestListener) => {
    server.on('request', handler).listen(port, '127.0.0.1');
    await once(server, 'listening');
  };
  t.after(async () => {
    if (server.listening) await promisify(server.close.bind(server))();
    else if (existsSync(join(dataDir, 'daemon.json'))) await stopDaemon(endpoint);
    await rm(dataDir, { recursive: true, force: true, maxRetries: 4 });
  });
  return { endpoint, dataDir, port, args, cli, listen, server };
}

test('a rogue listener receives no Bearer, including after closing a valid proof connection', async t => {
  const { dataDir, args, cli, listen } = await sandbox(t);
  await (await startService({ dataDir })).close();
  const scopes = new Set<string>();
  const nonces = new Set<string>();
  let credentials = 0;
  await listen((req, res) => {
    if (req.headers.authorization || req.headers['x-sitrepd-read-proof']) credentials++;
    const url = new URL(req.url!, 'http://127.0.0.1');
    if (url.pathname !== '/api/auth/proof') return res.end('{}');
    const scope = url.searchParams.get('scope')!;
    const nonce = url.searchParams.get('nonce')!;
    scopes.add(scope);
    assert.match(nonce, /^[a-f0-9]{32}$/);
    assert.ok(!nonces.has(nonce));
    nonces.add(nonce);
    if (scope === 'read') res.end('{}');
    else if (scope === 'report') res.end(JSON.stringify({ proof: '0'.repeat(64) }));
    else {
      // Even a correct proof is useless once the socket closes.
      res.setHeader('connection', 'close');
      relayProof(req, res, dataDir);
    }
  });
  const mcp = new Client({ name: 'proof', version: '1' });
  await mcp.connect(new StdioClientTransport({ command: executable, args: ['mcp', ...args], cwd: dataDir }));
  try {
    const get = await mcp.callTool({ name: 'get_task', arguments: { task_id: first.task_id } });
    const post = await mcp.callTool({ name: 'report_event', arguments: first });
    assert.ok(get.isError && post.isError);
    assert.ok(!/[a-f0-9]{64}/i.test(JSON.stringify([get, post])));
    await assert.rejects(cli('pair', 'ABC-234'));
    assert.deepEqual(scopes, new Set(['read', 'report', 'admin']));
    assert.equal(credentials, 0);
  } finally {
    await mcp.close();
  }
});

test('client refuses credentials under a redirected ancestor even with valid proof', async t => {
  const { dataDir, args, cli, listen } = await sandbox(t);
  const child = join(dataDir, 'private');
  await (await startService({ dataDir: child })).close();
  const alias = dataDir + '-alias';
  await symlink(dataDir, alias, 'junction');
  t.after(() => unlink(alias));
  let authorized = 0;
  await listen((req, res) => {
    if (relayProof(req, res, child)) return;
    if (req.headers.authorization) authorized++;
    res.end('{"ok":true}');
  });
  args[3] = join(alias, 'private');
  await assert.rejects(cli('pair', 'ABC-234'));
  assert.equal(authorized, 0);
  args[3] = child;
  await cli('pair', 'ABC-234');
  assert.equal(authorized, 1);
});

for (const action of ['down', 'restart']) {
  test(`${action} migrates only a matching live v0.4.0 instance, then waits for SQLite release`, async t => {
    const { endpoint, port, dataDir, cli, server, listen } = await sandbox(t);
    const owner = { pid: process.pid, port, data_dir: dataDir, started_at: new Date().toISOString() };
    const legacy = { ...owner, ok: true, version: '0.4.0', instance: randomUUID() };
    const path = join(dataDir, 'daemon.json');
    const token = randomBytes(32).toString('hex');
    const tokenPath = join(dataDir, 'write.token');
    await writeFile(path, JSON.stringify(owner), { mode: 0o600 });
    await writeFile(tokenPath, token, { mode: 0o600 });
    const db = new DatabaseSync(join(dataDir, 'sitrepd.sqlite'));
    db.exec('BEGIN EXCLUSIVE');
    let health = JSON.stringify(legacy);
    let status = 200;
    let authorized = 0;
    const checked = new WeakSet();
    await listen((req, res) => {
      if (req.headers.authorization) authorized++;
      if (req.url === '/api/health') {
        checked.add(req.socket);
        return res.writeHead(status).end(health);
      }
      if (req.url !== '/api/shutdown') return res.writeHead(404).end('{}');
      assert.equal(req.method, 'POST');
      assert.ok(checked.has(req.socket));
      assert.ok(req.headers.authorization === 'Bearer ' + token);
      assert.equal(req.headers['x-sitrepd-instance'], legacy.instance);
      res.setHeader('connection', 'close');
      res.end(JSON.stringify({ ok: true, instance: legacy.instance }));
      server.close();
      void unlink(path);
      setTimeout(() => { if (db.isOpen) db.close(); }, 250);
    });
    try {
      await assert.rejects(cli('up'));
      for (const change of [{ pid: owner.pid + 1 }, { data_dir: join(dataDir, 'other') }, { port: 1 },
        { started_at: new Date(0).toISOString() }, { instance: 'invalid' }, { ok: false }, { version: '0.4.1' },
        { auth_v: 2 }]) {
        health = JSON.stringify({ ...legacy, ...change });
        await assert.rejects(cli(action));
      }
      health = '{';
      await assert.rejects(cli(action));
      health = JSON.stringify(legacy);
      for (status of [401, 403]) await assert.rejects(cli(action));
      status = 200;
      await assert.rejects(cli(action, '--expect-instance', legacy.instance));
      assert.equal(authorized, 0);
      await cli(action);
      assert.equal(authorized, 1);
      assert.ok(!db.isOpen);
      assert.ok(await readFile(tokenPath, 'utf8') === token);
      const current = await getHealth(endpoint);
      if (action === 'down') assert.equal(current, null);
      else assert.partialDeepStrictEqual(current, { auth_v: 2, read_auth: true, data_dir: dataDir, port });
    } finally {
      if (db.isOpen) db.close();
    }
  });
}

test('--demo with existing data never exposes task history', async t => {
  const { dataDir, endpoint } = await sandbox(t);
  const client = new TestClient(endpoint);
  const real = await startService(endpoint);
  try {
    await client.report(first);
  } finally {
    await real.close();
  }
  const demo = await startService({ ...endpoint, demo: true });
  try {
    assert.partialDeepStrictEqual(await getHealth(endpoint), { demo: true, read_auth: true });
    assert.equal((await client.get(first.task_id)).goal, first.text);
    for (const path of ['api/tasks', 'api/tasks/' + first.task_id]) {
      const reply = await fetch(client.url + path);
      assert.equal(reply.status, 401);
      assert.ok(!(await reply.text()).includes(first.text));
    }
  } finally {
    await demo.close();
  }
});

test('startup rejects shared, linked, and malformed credentials without replacing them', async t => {
  const { dataDir, cli } = await sandbox(t);
  await (await startService({ dataDir })).close();
  const path = join(dataDir, 'read.token');
  const alias = join(dataDir, 'alias');
  const original = await readFile(path, 'utf8');
  await link(path, alias);
  await assert.rejects(cli('up'));
  assert.ok(await readFile(alias, 'utf8') === original);
  await unlink(alias);
  if (process.platform !== 'win32') {
    await chmod(path, 0o644);
    await assert.rejects(cli('up'));
    await chmod(path, 0o600);
    await chmod(dataDir, 0o755);
    await assert.rejects(cli('up'));
    await chmod(dataDir, 0o700);
    await unlink(path);
    await writeFile(alias, original, { mode: 0o600 });
    await symlink(alias, path);
    await assert.rejects(cli('up'));
    await unlink(path);
  }
  await writeFile(path, 'invalid', { mode: 0o600 });
  await assert.rejects(cli('up'));
  assert.equal(await readFile(path, 'utf8'), 'invalid');
});

test('pair commands include explicit and implicit browser ports except the CLI default', () => {
  for (const [origin, suffix] of [
    ['http://127.0.0.1/', ' --port 80'], ['https://127.0.0.1/', ' --port 443'],
    ['http://127.0.0.1:4317/', ''], ['http://127.0.0.1:5180/', ' --port 5180'],
  ]) {
    assert.equal(pairCommand('K7M-4Q2', new URL(origin)), 'sitrepd pair K7M-4Q2' + suffix);
  }
});

test('startup refuses redirected directories before initializing any files', async t => {
  const { dataDir, port } = await sandbox(t);
  const junction = dataDir + '-junction';
  await symlink(dataDir, junction, 'junction');
  t.after(() => unlink(junction));
  for (const command of ['serve', 'up']) {
    for (const dir of [junction, join(junction, 'child')]) {
      await assert.rejects(promisify(execFile)(executable,
        [command, '--port', String(port), '--data-dir', dir],
        { cwd: dataDir, windowsHide: true, timeout: 5000, env: {
          PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dataDir, USERPROFILE: dataDir,
        } }), { code: 1 });
      assert.deepEqual(await readdir(dataDir), []);
    }
  }
});

test('startup rejects linked and non-private guards without touching their contents', async t => {
  const { dataDir, cli } = await sandbox(t);
  const path = join(dataDir, 'startup.guard');
  const alias = join(dataDir, 'alias');
  await writeFile(alias, 'keep', { mode: 0o600 });
  await link(alias, path);
  await assert.rejects(cli('up'), /startup\.guard/);
  await unlink(path);
  if (process.platform !== 'win32') {
    await symlink(alias, path);
    await assert.rejects(cli('up'), /startup\.guard/);
    await unlink(path);
  }
  await writeFile(path, 'keep', { mode: 0o600 });
  if (process.platform === 'win32') {
    await promisify(execFile)('icacls.exe', [path, '/grant', '*S-1-5-19:R'], { windowsHide: true });
  } else {
    await chmod(path, 0o644);
  }
  await assert.rejects(cli('up'), /startup\.guard/);
  assert.deepEqual((await readdir(dataDir)).sort(), ['alias', 'startup.guard']);
  for (const file of [alias, path]) assert.equal(await readFile(file, 'utf8'), 'keep');
});
