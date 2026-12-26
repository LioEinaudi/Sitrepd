// Run after npm run build and cargo test --locked. Fault injection uses the
// debug CLI that Cargo builds for the integration tests.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  cpSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { Agent, createServer, request } from 'node:http';
import { createServer as secureServer } from 'node:https';
import { connect, createServer as tcpServer } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buffer } from 'node:stream/consumers';
import { test, describe } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { bearer, executable, freePort, privateTempDir, readToken, TestClient } from '../../dist/tests/backend.js';

const run = promisify(execFile);
const windows = process.platform === 'win32';
const debug = join(dirname(executable), '..', 'debug', basename(executable));
const MiB = 1024 * 1024;
const host = '127.0.0.1';
const branch = 'refs/heads/main';
const manifest = '{"format":"sitrepd-sync-v1","schema_version":1}\n';
const digest = data => createHash('sha256').update(data).digest('hex');
const read = path => readFileSync(path, 'utf8');
const json = path => JSON.parse(read(path));
const write = (path, data) => writeFileSync(path, data, { mode: 0o600 });
const dir = path => { mkdirSync(path, { mode: 0o700, recursive: true }); return path; };
const shell = path => "'" + path.replaceAll('\\', '/').replaceAll("'", "'\\''") + "'";

function fixture(t) {
  const root = realpathSync(privateTempDir());
  const remote = join(root, 'private.git');
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    HOME: root, USERPROFILE: root, TMP: root, TEMP: root, TMPDIR: root,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, '.gitconfig'),
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'test@example.invalid',
    SITREPD_TEST_LOCAL_REMOTE: '1', SITREPD_AUTO_START: '0',
  };
  const options = { cwd: root, env, windowsHide: true, timeout: 180_000, maxBuffer: 160 * MiB };
  const git = (args, input, more = {}) => execFileSync('git', ['--git-dir', remote, ...args],
    { ...options, input, encoding: 'utf8', stdio: 'pipe', ...more });
  const config = (key, value) => git(['config', '--global', '--add', key, value]);
  const head = () => git(['rev-parse', branch]).trim();
  const paths = () => git(['ls-tree', '-r', '--name-only', branch]).trim().split('\n');
  const show = path => git(['show', branch + ':' + path]);
  git(['init', '--bare', '--initial-branch=main']);
  const running = new Set();
  t.after(async () => {
    for (const child of running) {
      if (child.exitCode === null && !child.signalCode) {
        child.kill('SIGKILL');
        await once(child, 'close');
      }
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 8 });
  });

  // Construct test remotes exclusively via plumbing, without a checkout,
  // text conversion, ignore rules, or OS interpretation of tree names.
  function commit(entries, parent = null) {
    const headers = ['commit ' + branch, 'committer Fixture <test@example.invalid> 1767225600 +0000',
      'data 4', 'test', ...(parent ? ['from ' + parent] : ['deleteall'])];
    let script = headers.join('\n') + '\n';
    for (const [path, data, mode = '100644'] of entries) {
      if (data === null) script += 'D ' + path + '\n';
      else if (mode === '160000') script += 'M ' + mode + ' ' + data + ' ' + path + '\n';
      else script += 'M ' + mode + ' inline ' + path + '\ndata ' + Buffer.byteLength(data) + '\n' + data + '\n';
    }
    git(['-c', 'core.ignoreCase=false', 'fast-import', '--force', '--quiet'], script + '\ndone\n');
    return head();
  }
  const seed = (...entries) => commit([['manifest.json', manifest], ...entries]);

  async function peer(name) {
    const port = await freePort();
    const dataDir = join(root, name + '-data');
    const vault = join(root, name + '-vault');
    const workspace = dir(join(root, name + '-work'));
    const target = ['--port', String(port), '--data-dir', dataDir];
    const cliOptions = (override = {}) => ({
      ...options, cwd: workspace, env: {
        ...env, SITREPD_PORT: String(port), SITREPD_DATA_DIR: dataDir, ...override,
      },
    });
    const cli = async (...args) => (await run(executable, args, cliOptions())).stdout;
    const client = new TestClient({ port, dataDir });
    const syncArgs = args => ['sync', ...args, '--json'];
    const sync = async (args, override = {}, binary = executable) => {
      const { stdout, stderr } = await run(binary, syncArgs(args), cliOptions(override));
      assert.equal(stderr, '');
      const result = JSON.parse(stdout);
      assert.equal(result.ok, true);
      return result;
    };
    const fails = async (args, code, override = {}, binary = executable) => {
      let result;
      await assert.rejects(sync(args, override, binary), err => {
        assert.equal(err.code, 1, err.message);
        assert.equal(err.stdout, '');
        result = JSON.parse(err.stderr);
        assert.equal(result.ok, false);
        if (code) assert.ok([code].flat().includes(result.error), err.stderr);
        assert.match(result.error, /^[A-Z_]+$/);
        assert.doesNotMatch(err.stderr, /CANARY|\.token|Bearer |https?:|ssh:|\.git\b/);
        assert.ok(!err.stderr.includes(root));
        return true;
      });
      return result;
    };
    const init = (...args) => sync(['init', '--vault', vault, '--remote', remote, ...args]);
    const api = async (path, body, scope = 'admin') => {
      const response = await fetch(client.url + 'api/' + path, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
        headers: { ...bearer(dataDir, scope), 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const reply = await response.json();
      assert.equal(response.status, 200, JSON.stringify(reply));
      return reply;
    };
    const policy = (project, overrides) => api('privacy/policy', { project, privacy: { policy: 'standard', ...overrides } });
    let server;
    let closed;
    async function start(...flags) {
      assert.equal(server, undefined);
      server = spawn(executable, ['serve', '--daemon', ...target, ...flags],
        { ...cliOptions(), timeout: 0 });
      running.add(server);
      let failure = '';
      server.stderr.on('data', chunk => { failure += chunk; });
      closed = once(server, 'close');
      const [line] = await Promise.race([
        once(server.stdout, 'data', { signal: AbortSignal.timeout(15_000) }),
        closed.then(() => { throw Error(failure || 'Server exited'); }),
      ]);
      assert.ok(line.toString().includes('http://' + host + ':' + port));
      server.stdout.resume();
    }
    async function stop() {
      await cli('down', ...target);
      const [code] = await closed;
      assert.equal(code, 0);
      running.delete(server);
      server = undefined;
    }
    const file = (...names) => join(dataDir, ...names);
    const state = () => json(file('sync.json'));
    function inspect(action) {
      assert.equal(server, undefined, 'Cold SQLite inspection only');
      const db = new DatabaseSync(file('sitrepd.sqlite'));
      try {
        if (action) return action(db);
        return { events: db.prepare('SELECT * FROM events ORDER BY task_id, seq').all(),
          tasks: db.prepare('SELECT * FROM tasks ORDER BY task_id').all() };
      } finally { db.close(); }
    }
    function seal() {
      const active = join(vault, 'generations', state().active_generation);
      return [digest(readFileSync(file('sync.json'))), ...readdirSync(active, { recursive: true })
        .filter(path => statSync(join(active, path)).isFile()).sort()
        .map(path => [path, digest(readFileSync(join(active, path)))])];
    }
    const generations = () => readdirSync(join(vault, 'generations')).sort();
    const add = (...args) => client.report(event(...args));
    async function pause(args, point) {
      const child = spawn(debug, syncArgs(args), cliOptions({ SITREPD_TEST_SYNC_PAUSE: point }));
      running.add(child);
      let stdout = '', stderr = '';
      child.stdout.on('data', data => { stdout += data; });
      child.stderr.on('data', data => { stderr += data; });
      const done = once(child, 'close');
      for (let i = 0; i < 2_000 && child.exitCode === null; i++) {
        if (existsSync(file('sync.paused'))) {
          return async (kill = true, expected = 0) => {
            if (kill) child.kill('SIGKILL');
            else write(file('sync.continue'), '');
            const [code] = await done;
            running.delete(child);
            for (const marker of ['sync.paused', 'sync.continue']) rmSync(file(marker), { force: true });
            if (kill) return;
            assert.equal(code, expected, stderr || stdout);
            return JSON.parse(code ? stderr : stdout);
          };
        }
        await delay(25);
      }
      assert.fail('Sync did not reach ' + point + ': ' + stderr + stdout);
    }
    return { name, port, dataDir, vault, workspace, file, target, client, start, stop, add, api, policy,
      init, cli, cliOptions, sync, fails, inspect, state, seal, generations, pause };
  }
  return { root, remote, env, options, git, config, head, paths, show, seed, commit, peer };
}

const project = 'Shipping';
const goal = 'Improve retry handling';
const date = '2026-01-01T00:00:00.000Z';
function event(task_id, base_version = 0, fields = {}) {
  return { v: 1, task_id, event_id: 'e' + (base_version + 1), actor: 'codex',
    base_version, text: goal, next: 'Verify', type: base_version ? 'progress' : 'start',
    ...(!base_version && { project }), ...fields };
}

function record(task, seq = 1, received_at = date, extra = {}) {
  const canonical_payload = event(task, seq - 1, extra);
  return { v: 1, task_id: task, seq, event_id: canonical_payload.event_id, received_at, canonical_payload };
}

function segment(records, data = records.map(r => JSON.stringify(r) + '\n').join('')) {
  const key = digest(records[0].task_id);
  const num = n => String(n).padStart(10, '0');
  return ['v1/tasks/' + key.slice(0, 2) + '/' + key + '/' + num(records[0].seq) + '-'
    + num(records.at(-1).seq) + '-' + digest(data).slice(0, 16) + '.ndjson', data];
}

function fullEvent(task, index = 0) {
  const start = event(task, index, { detail: '界'.repeat(4_000), files: ['x'.repeat(238)] });
  const remaining = 16_384 - Buffer.byteLength(JSON.stringify(start));
  const slots = Math.ceil(remaining / 259);
  const fill = remaining - slots * 3;
  for (let i = 0; i < slots; i++) {
    start.files.push('q'.repeat(Math.floor(fill / slots) + Number(i < fill % slots)));
  }
  assert.equal(Buffer.byteLength(JSON.stringify(start)), 16_384);
  return start;
}

// A fresh reader process per sample keeps the high-water marks independent.
// The RSS value is the Node reader's peak, excluding Git child processes.
function benchmarkReader(exec, from, to) {
  let calls = 0;
  function git(args, input) {
    calls++;
    return exec('git', args, { input, encoding: 'utf8', maxBuffer: 32 * 1024 ** 2, windowsHide: true });
  }
  const started = performance.now();
  const paths = (from ? git(['diff-tree', '--no-commit-id', '-r', '--name-only', '-z', from, to])
    : git(['ls-tree', '-r', '--name-only', '-z', to])).split('\0').filter(path => path.endsWith('.ndjson'));
  let rows = 0;
  if (paths.length) {
    const objects = git(['cat-file', '--batch'], paths.map(path => to + ':' + path + '\n').join(''));
    for (const line of objects.split('\n')) {
      if (line.startsWith('{') && JSON.parse(line).v === 1) rows++;
    }
  }
  console.log(JSON.stringify({ ms: +(performance.now() - started).toFixed(2),
    reader_peak_KiB: process.resourceUsage().maxRSS, git_calls: calls, paths: paths.length, rows }));
}

describe('sync', { concurrency: 1 }, () => {
  test('D1 measures restore, unchanged and incremental Git reads at equal event counts', t => {
    const { root, remote, options, git, seed, commit } = fixture(t);
    const tasks = Array.from({ length: 32 }, (_, task) => Array.from({ length: 256 },
      (_, seq) => record('bench-' + task, seq + 1)));
    const results = {};
    for (const layout of ['segmented', 'single_file']) {
      const entries = rows => layout === 'segmented' ? [0, 64, 128, 192].map(n => segment(rows.slice(n, n + 64)))
        : [[digest(rows[0].task_id) + '.ndjson', segment(rows)[1]]];
      const first = seed(...tasks.flatMap(entries));
      const changed = tasks.slice(0, 8).map(rows => {
        const next = record(rows[0].task_id, 257);
        return layout === 'segmented' ? segment([next]) : entries([...rows, next])[0];
      });
      const second = commit(changed, first);
      git(['repack', '-ad']);
      for (const [phase, from, to, expected] of [
        ['restore', '', first, 8192], ['unchanged', first, first, 0],
        ['incremental', first, second, layout === 'segmented' ? 8 : 2056],
      ]) {
        const script = "import { execFileSync } from 'node:child_process'; (" + benchmarkReader +
          ")(execFileSync, ...process.argv.slice(1));";
        const result = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script, from, to],
          { ...options, cwd: root, env: { ...options.env, GIT_DIR: remote } }));
        assert.equal(result.rows, expected);
        assert.equal(result.git_calls, expected ? 2 : 1);
        assert.ok(result.ms > 0 && result.reader_peak_KiB > 0);
        results[layout + '/' + phase] = result;
      }
    }
    t.diagnostic('D1 ' + JSON.stringify(results));
  });


  async function admin(t, peer) {
    const { dataDir, port } = peer;
    const agent = new Agent({ keepAlive: true, maxSockets: 1, timeout: 45_000 });
    const close = () => agent.destroy();
    t.after(close);
    function send(path, body, headers = bearer(dataDir, 'admin')) {
      const data = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
      return new Promise((resolve, reject) => {
        const req = request({ host, port, agent, path, method: data === undefined ? 'GET' : 'POST',
          signal: AbortSignal.timeout(15_000),
          headers: { ...headers, ...(data !== undefined && {
            'content-type': 'application/json', 'content-length': Buffer.byteLength(data),
          }) },
        }, res => {
          const socket = res.socket;
          buffer(res).then(bytes => resolve({ status: res.statusCode, bytes, socket }), reject);
        });
        req.once('error', reject);
        req.end(data);
      });
    }
    async function call(path, body, expected = 200, headers) {
      const nonce = randomBytes(16).toString('hex');
      const proof = await send('/api/auth/proof?scope=admin&nonce=' + nonce, undefined, {});
      assert.equal(proof.status, 200);
      assert.equal(JSON.parse(proof.bytes).proof, createHmac('sha256', readToken(dataDir, 'admin'))
        .update('sitrepd-v2-proof:admin:' + nonce + ':' + port).digest('hex'));
      const result = await send('/api/sync/' + path, body, headers);
      assert.equal(result.socket, proof.socket);
      assert.ok([expected].flat().includes(result.status), path + ' returned ' + result.status + ': ' +
        result.bytes.toString().slice(0, 100));
      return JSON.parse(result.bytes);
    }
    const index = () => call('index');
    async function begin(records, changes = {}, status = 200, size = 0) {
      const { instance, database_id, policy_revision } = await index();
      const bytes = Buffer.byteLength(segment(records)[1]);
      const body = JSON.stringify({ instance, database_id, policy_revision, events: records.length, bytes, ...changes });
      return call('import/begin', body.padEnd(size), status);
    }
    return { send, call, close, begin, index };
  }

  test('online Admin proof, browser boundary, 32 KiB requests and versioned, expiring import sessions', async t => {
    const p = await fixture(t).peer('admin');
    await p.start();
    const a = await admin(t, p);
    for (const headers of [{}, bearer(p.dataDir, 'admin')]) {
      assert.equal((await a.send('/api/sync/index', undefined, headers)).status, 401);
    }
    await a.call('index', undefined, [401, 403], bearer(p.dataDir, 'read'));
    for (const key of ['cookie', 'origin', 'sec-fetch-site', 'x-sitrepd-tab', 'host']) {
      await a.call('index', undefined, 403, { ...bearer(p.dataDir, 'admin'), [key]: 'other.invalid' });
    }
    const rows = [record('upload')];
    await a.begin(rows, {}, 413, 32_769);
    await a.begin(rows, { bytes: 128 * MiB + 1 }, [400, 413]);
    await a.begin(rows, { events: 65_537 }, [400, 413]);
    await a.begin(rows, { database_id: '0'.repeat(64) }, [400, 409]);
    await a.begin(rows, { instance: '00000000-0000-0000-0000-000000000001' }, [400, 409]);
    const entries = () => readdirSync(p.dataDir).sort();
    const initial = entries();
    const pending = await a.begin(rows, {}, 200, 32_768);
    const second = await admin(t, p);
    await second.begin(rows, {}, [409, 503]);
    await a.call('import/abort', pending);
    assert.deepEqual(entries(), initial);
    const stage = async (connection = a) => {
      const { session } = await connection.begin(rows);
      await connection.call('import/chunk', { session, expected: [['upload', 0]] });
      await connection.call('import/chunk', { session, records: rows });
      return { session };
    };
    const stalePolicy = await stage();
    await p.policy(project, { allow_detail: false });
    await a.call('import/commit', stalePolicy, [400, 409]);
    assert.deepEqual(await p.client.list(), []);
    const staleVersion = await stage();
    await p.add('upload', 0, { text: 'Local append during upload' });
    await a.call('import/commit', staleVersion, 409);
    assert.equal((await p.client.get('upload')).goal, 'Local append during upload');
    const anchor = await a.index();
    assert.equal(anchor.tasks.upload.target_version, 1);
    await p.add('upload', 1);
    const slice = 'tasks/upload?after_seq=0&up_to_seq=1&limit=';
    const page = await a.call(slice + '64');
    assert.equal(page.records.length, 1);
    assert.equal(page.records[0].canonical_payload.text, 'Local append during upload');
    assert.equal(page.instance, anchor.instance);
    assert.equal(page.database_id, anchor.database_id);
    await a.call(slice + '65', undefined, 400);
    await a.call(slice + '0', undefined, 400);
    await p.api('rollover', { v: 1, request_id: 'during-export', task_id: 'upload', base_version: 2,
      actor: 'codex', summary: 'Complete', goal, next: 'Verify', evidence: 'Tests passed' }, 'report');
    assert.deepEqual((await a.call(slice + '1')).records, page.records);
    await p.policy(project, { allow_detail: true });
    assert.notEqual((await a.index()).policy_revision, anchor.policy_revision);
    const stable = entries();
    await stage();
    a.close();
    // Disconnect cleanup runs on the server's connection task. Wait for
    // both the upload slot and directory to settle under concurrent CI load.
    for (let attempt = 0; attempt < 80; attempt++) {
      await delay(25);
      const probe = await second.begin(rows, {}, [200, 409, 503]);
      if (probe.session) {
        await second.call('import/abort', probe);
        if (entries().every(name => stable.includes(name))) break;
      }
    }
    assert.deepEqual(entries(), stable);
    const old = await stage(second);
    second.close();
    await p.stop();
    await p.start();
    const after = await admin(t, p);
    assert.notEqual((await after.index()).instance, anchor.instance);
    assert.deepEqual(entries(), stable);
    await after.call('import/commit', old, [400, 404, 409]);
    await after.call('import/abort', await stage(after));
    assert.deepEqual(entries(), stable);
    assert.equal((await p.client.get('upload')).version, 3);
    await p.stop();
  });

  test('full events, online transfer, offline idempotence and exact SQLite histories in both directions', async t => {
    const f = fixture(t);
    f.config('core.autocrlf', 'true');
    const a = await f.peer('one'), b = await f.peer('two');
    await a.start();
    await b.start();
    await a.init();
    await b.init();
    for (const task of ['CON', 'con', 'AUX', 'NUL', '-p:1']) await a.add(task);
    for (let i = 0; i < 4; i++) await a.client.report(fullEvent('wide', i));
    for (let i = 0; i < 67; i++) await a.add('paged', i);
    assert.equal((await a.sync(['status'])).pending_export, 76);
    assert.equal((await a.sync(['push', '--dry-run'])).exported, 0);
    assert.deepEqual(f.git(['for-each-ref']), '');
    assert.equal((await a.sync(['push'])).exported, 76);
    assert.equal(f.show('manifest.json'), manifest);
    const paths = f.paths().filter(path => path !== 'manifest.json');
    assert.equal(paths.length, 7);
    for (const path of paths) {
      const raw = f.show(path);
      assert.ok(raw.endsWith('\n') && !raw.includes('\r'));
      const rows = raw.trim().split('\n').map(line => JSON.parse(line));
      assert.deepEqual(segment(rows), [path, raw]);
      if (rows[0].task_id === 'wide') {
        assert.equal(rows.length, 4);
        for (const row of rows) assert.equal(Buffer.byteLength(JSON.stringify(row.canonical_payload)), 16_384);
      }
    }
    assert.equal(f.git(['log', '-1', '--format=%an %ae %cn %ce']).trim(),
      'sitrepd sitrepd@localhost sitrepd sitrepd@localhost');
    assert.equal((await b.sync(['pull'])).imported, 76);
    assert.deepEqual(await b.client.get('wide'), await a.client.get('wide'));
    await b.add('paged', 67, { text: 'From a second device', actor: 'claude' });
    await b.stop();
    assert.equal((await b.sync(['run'])).exported, 1);
    assert.equal((await a.sync(['pull'])).imported, 1);
    await a.stop();
    assert.deepEqual(a.inspect(), b.inspect());
    const before = a.inspect();
    const oid = f.head();
    const original = a.state().active_generation;
    for (const command of ['pull', 'push', 'run']) {
      const result = await a.sync([command]);
      assert.equal(result.imported + result.exported, 0);
      assert.equal(f.head(), oid);
      assert.deepEqual(a.inspect(), before);
      assert.deepEqual(a.generations(), [original]);
    }
    const status = await a.sync(['status']);
    assert.equal(status.pending_export + status.pending_import + status.outbox_pending, 0);
    assert.equal(status.last_verified_commit, oid);
  });

  test('status is local, configuration is opt-in and diagnostics never reflect untrusted input', async t => {
    const f = fixture(t);
    const p = await f.peer('options');
    const badPath = { PATH: dir(join(f.root, 'empty-bin')) };
    const status = await p.sync(['status'], badPath);
    assert.equal(status.configured, false);
    assert.ok(!existsSync(p.file('sync.json')) && !existsSync(p.vault));
    assert.match(await p.cli('sync', '--help'), /sync/);
    assert.match(await p.cli('sync', '-h'), /sync/);
    for (const args of [['--CANARY'], ['--remote', 'CANARY', '--remote', 'CANARY'],
      ['--port', 'CANARY'], ['--branch=CANARY', '--branch=main'], ['--dry-run', '--dry-run']]) {
      await p.fails(['init', '--vault', p.vault, ...args], 'INVALID_OPTIONS');
    }
    const invalid = ['https://CANARY@host/path', 'https://host/path?CANARY', 'http://host/CANARY',
      'https:///CANARY@host/path', 'https:////CANARY@host/path', 'https:///host', 'https:///host/path',
      'ssh://-CANARY@host/path', '-CANARY@host:path',
      'git://host/CANARY', 'ssh://user:CANARY@host/path', 'ext::CANARY', '-CANARY', 'host:path#CANARY',
      'ssh://host/CANARY\nfoo', 'Authorization: Bearer CANARY', f.remote, new URL('file:///CANARY').href];
    for (const remote of invalid) {
      await p.fails(['init', '--vault', p.vault, '--remote=' + remote], 'INVALID_REMOTE',
        { SITREPD_TEST_LOCAL_REMOTE: '0' });
    }
    assert.ok(!existsSync(p.file('sync.json')) && !existsSync(p.vault));
    for (const mode of ['--internal-tcp-meter', '--internal-upload-pack-meter', '--internal-receive-pack-meter']) {
      const args = mode.includes('tcp') ? [host, String(await freePort())] : [f.remote];
      await assert.rejects(p.cli('sync', mode, ...args));
    }
    await p.fails(['init', '--vault', p.vault, '--remote', f.remote], 'GIT_UNAVAILABLE', badPath);
    assert.ok(!existsSync(p.dataDir) && !existsSync(p.vault));
    if (!windows) {
      const git = join(badPath.PATH, 'git');
      writeFileSync(git, '#!/bin/sh\necho git version 2.29.9\n', { mode: 0o700 });
      await p.fails(['init', '--vault', p.vault, '--remote', 'git@localhost:private'], 'GIT_VERSION_UNSUPPORTED', badPath);
    }
    await p.init('--project', 'A', '--project', 'B');
    const offline = await p.sync(['status']);
    assert.equal(offline.configured, true);
    assert.equal(offline.last_verified_commit, null);
    assert.equal(offline.outbox_pending, 0);
    const saved = read(p.file('sync.json'));
    write(p.file('sync.json'), '{"remote_url":"CANARY"');
    await p.fails(['status'], 'VAULT_INVALID');
    write(p.file('sync.json'), saved);
    assert.equal((await p.sync(['status'])).configured, true);
  });

  test('owner binds kernel identity before cleanup, and nested and aliased roots are rejected', async t => {
    const f = fixture(t);
    const a = await f.peer('owner'), b = await f.peer('outsider'), c = await f.peer('copied');
    await a.start();
    await a.add('one');
    await a.stop();
    await a.init();
    await a.sync(['push']);
    const seal = a.seal();
    const owner = read(join(a.vault, 'owner.json'));
    assert.ok(!owner.includes(f.root) && !owner.toLowerCase().includes('data'));
    assert.equal(JSON.parse(owner).owner_id, a.state().owner_id);
    assert.match(JSON.parse(owner).owner_proof, /^[0-9a-f]{64}$/);
    const orphan = 'a'.repeat(32);
    dir(join(a.vault, 'generations', orphan));
    const occupied = dir(join(f.root, 'occupied'));
    write(join(occupied, 'unrelated'), 'keep');
    const mode = statSync(occupied).mode;
    for (const flags of [['--dry-run'], []]) {
      await b.fails(['init', '--vault', a.vault, '--remote', f.remote, ...flags], 'VAULT_ALREADY_BOUND');
      await b.fails(['init', '--vault', occupied, '--remote', f.remote, ...flags], 'UNSAFE_PATH');
      assert.deepEqual(readdirSync(occupied), ['unrelated']);
      assert.equal(read(join(occupied, 'unrelated')), 'keep');
      assert.equal(statSync(occupied).mode, mode);
      assert.ok(!existsSync(b.dataDir));
    }
    if (windows) {
      cpSync(a.dataDir, c.dataDir, { recursive: true });
    } else {
      // Preserve private modes so the test reaches physical ownership checks.
      execFileSync('cp', ['-Rp', a.dataDir, c.dataDir], f.options);
      assert.equal(statSync(c.dataDir).mode & 0o7777, 0o700);
      assert.equal(statSync(c.file('sync.json')).mode & 0o7777, 0o600);
    }
    assert.deepEqual(readFileSync(c.file('sync.json')), readFileSync(a.file('sync.json')));
    assert.notEqual(statSync(c.dataDir, { bigint: true }).ino, statSync(a.dataDir, { bigint: true }).ino);
    for (const cmd of ['status', 'pull', 'push', 'run']) {
      await c.fails([cmd], 'VAULT_ALREADY_BOUND');
      assert.ok(a.generations().includes(orphan));
      assert.deepEqual(a.seal(), seal);
    }
    assert.ok(a.generations().includes(orphan));
    assert.deepEqual(a.seal(), seal);
    const alias = join(f.root, 'alias');
    symlinkSync(a.vault, alias, windows ? 'junction' : 'dir');
    const repo = dir(join(f.root, 'project'));
    dir(join(repo, '.git'));
    for (const vault of [alias, b.workspace, join(b.workspace, 'inside'), b.dataDir, b.file('nested'),
      join(repo, 'inside'), join(f.remote, 'child')]) {
      await b.fails(['init', '--dry-run', '--vault', vault, '--remote', f.remote], ['UNSAFE_PATH', 'INVALID_REMOTE']);
      await b.fails(['init', '--vault', vault, '--remote', f.remote], ['UNSAFE_PATH', 'INVALID_REMOTE']);
    }
    await b.fails(['init', '--vault', b.vault, '--remote', f.remote, '--workspace', b.dataDir], 'UNSAFE_PATH');
    assert.deepEqual(a.seal(), seal);
    assert.ok(a.generations().includes(orphan));
  });

  test('case aliases of absent directories are refused before either root is created', async t => {
    const f = fixture(t);
    const p = await f.peer('paths');
    const other = join(f.root, 'PATHS-DATA');
    if (existsSync(join(f.root, 'PATHS-WORK'))) {
      for (const vault of [other, join(other, 'vault')]) {
        for (const preview of [['--dry-run'], []]) {
          await p.fails(['init', '--vault', vault, '--remote', f.remote, ...preview], 'UNSAFE_PATH');
          assert.ok(!existsSync(vault) && !existsSync(p.dataDir));
        }
      }
    }
    await p.init();
    assert.ok(p.state().owner_id);
  });

  test('offline store refuses another port and SQLite exclusive locks', async t => {
    const p = await fixture(t).peer('busy');
    await p.start();
    await p.init();
    await p.add('locked');
    await p.fails(['push', '--port', String(await freePort())], 'SYNC_BUSY');
    await p.stop();
    const db = new DatabaseSync(p.file('sitrepd.sqlite'));
    try {
      db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;');
      await p.fails(['pull'], 'STORE_BUSY');
    } finally { db.close(); }
    assert.equal(p.inspect().events.length, 1);
  });

  test('an unverified endpoint and unsafe database paths have distinct diagnostics', async t => {
    const f = fixture(t);
    const p = await f.peer('original');
    await p.start();
    await p.init();
    const other = await f.peer('other');
    await other.start();
    await p.fails(['status', '--port', String(other.port)], 'SYNC_ENDPOINT_UNVERIFIED');
    await other.stop();
    await p.stop();
    const db = p.file('sitrepd.sqlite');
    const alias = p.file('alias');
    linkSync(db, alias);
    try {
      await p.fails(['status'], 'UNSAFE_PATH');
    } finally { rmSync(alias); }
    const sidecar = p.file('sitrepd.sqlite-journal');
    write(alias, 'CANARY');
    linkSync(alias, sidecar);
    try {
      await p.fails(['pull'], 'UNSAFE_PATH');
    } finally { rmSync(sidecar); }
    assert.equal(read(alias), 'CANARY');
    assert.equal((await p.sync(['status'])).configured, true);
  });

  test('bare repository enumeration rejects reparse points before transport', async t => {
    const f = fixture(t);
    const p = await f.peer('redirect');
    const link = join(f.remote, 'objects', 'redirect');
    const outside = dir(join(f.root, 'outside'));
    symlinkSync(outside, link, windows ? 'junction' : 'dir');
    try {
      await p.fails(['init', '--vault', p.vault, '--remote', f.remote], 'VAULT_INVALID');
    } finally { rmSync(link); }
    write(join(outside, 'file'), 'CANARY');
    try { symlinkSync(join(outside, 'file'), link, 'file'); }
    catch (err) {
      if (!windows || err.code !== 'EPERM') throw err;
      t.diagnostic('File symlink unavailable on this account. Junction rejection verified.');
    }
    if (existsSync(link)) {
      try { await p.fails(['init', '--vault', p.vault, '--remote', f.remote], 'VAULT_INVALID'); }
      finally { rmSync(link); }
    }
    assert.equal((await p.init()).configured, true);
  });

  async function upload(a, records) {
    const { session } = await a.begin(records);
    await a.call('import/chunk', { session, expected: [[records[0].task_id, 0]] });
    let chunk = [], size = 0;
    async function flush() {
      const body = { session, records: chunk };
      assert.ok(Buffer.byteLength(JSON.stringify(body)) <= 32_768);
      await a.call('import/chunk', body);
      chunk = [];
      size = 0;
    }
    for (const r of records) {
      const bytes = Buffer.byteLength(JSON.stringify(r)) + 1;
      if (size + bytes > 32_000) await flush();
      chunk.push(r);
      size += bytes;
    }
    if (size) await flush();
    await a.call('import/commit', { session });
  }

  test('deterministic splitting at 2048 rows or 4 MiB and equivalent overlapping segments', async t => {
    const f = fixture(t);
    const p = await f.peer('split');
    await p.start();
    await p.init();
    const a = await admin(t, p);
    const small = Array.from({ length: 2049 }, (_, i) => record('small', i + 1));
    const large = Array.from({ length: 260 }, (_, i) => {
      const row = record('big', i + 1);
      const { detail, files, next, type, project, ...common } = fullEvent('big', i);
      row.canonical_payload = { ...common, detail, files, next, type, project };
      return row;
    });
    await upload(a, small);
    await upload(a, large);
    await p.stop();
    assert.equal((await p.sync(['push'])).exported, 2309);
    const cuts = [segment(small.slice(0, 2048)), segment(small.slice(2048))];
    let split = 0, segmentBytes = 0;
    for (const r of large) {
      segmentBytes += Buffer.byteLength(JSON.stringify(r)) + 1;
      if (segmentBytes > 4 * MiB) break;
      split++;
    }
    cuts.push(segment(large.slice(0, split)), segment(large.slice(split)));
    assert.deepEqual(f.paths().sort(), ['manifest.json', ...cuts.map(([path]) => path)].sort());
    for (const [path, data] of cuts) assert.ok(f.show(path) === data);
    const before = p.inspect();
    f.commit([segment(small.slice(0, 103)), segment(small.slice(103))], f.head());
    const again = await p.sync(['pull']);
    assert.equal(again.conflicts + again.imported, 0);
    assert.deepEqual(p.inspect(), before);
  });

  test('many immutable segments fit through stdin and survive a later append', async t => {
    const f = fixture(t);
    const p = await f.peer('stream');
    const files = Array.from({ length: 350 }, (_, i) => segment([record('series', i + 1)]));
    assert.ok(files.map(([path]) => path).join(' ').length > 32_767);
    const first = f.seed(...files);
    await p.init();
    assert.equal((await p.sync(['pull'])).imported, 350);
    await p.start();
    await p.add('series', 350);
    await p.stop();
    await p.sync(['push']);
    assert.equal(f.git(['rev-parse', 'main^']).trim(), first);
    assert.equal(f.paths().length, 352);
    assert.equal(f.git(['diff-tree', '--no-commit-id', '-r', '--name-status', first, f.head()]).trim().split('\n').length, 1);
  });

  test('rollovers preserve timestamps and parents, while a second rollover child and a 1 ms fork isolate entire chains', async t => {
    const f = fixture(t);
    const a = await f.peer('source'), b = await f.peer('blank');
    await a.start();
    await a.add('z-root');
    await a.add('a-child', 0, { parent_task: 'z-root' });
    const finish = await a.api('rollover', { v: 1, request_id: 'deliver', task_id: 'a-child', base_version: 1,
      actor: 'codex', summary: 'Verified', evidence: 'Passed', goal, next: 'Verify' }, 'report');
    await a.add('fork');
    await a.add('fork-child', 0, { parent_task: 'fork' });
    await a.stop();
    await a.init();
    await a.sync(['push']);
    const child = finish.start.task_id;
    const source = a.inspect();
    const restored = await f.peer('restore');
    await restored.init();
    await restored.sync(['pull']);
    assert.deepEqual(restored.inspect(), source);
    const get = id => {
      const path = f.paths().find(path => path.includes(digest(id)));
      return JSON.parse(f.show(path).split('\n')[0]);
    };
    const duplicate = get(child);
    duplicate.task_id = duplicate.canonical_payload.task_id = 'ro-' + '1'.repeat(32);
    duplicate.event_id = duplicate.canonical_payload.event_id = 'ro-st-' + '2'.repeat(32);
    const fork = get('fork');
    fork.received_at = new Date(Date.parse(fork.received_at) + 1).toISOString();
    f.commit([segment([fork]), segment([duplicate]), segment([record('healthy')]),
      segment([record('missing', 1, date, { parent_task: 'unknown' })]),
      segment([record('skew', 1, '2099-01-01T00:00:00.000Z'), record('skew', 2, '2001-01-01T00:00:00.000Z')])],
    f.head());
    await b.init();
    for (const peer of [a, b]) {
      const result = await peer.sync(['pull']);
      assert.equal(result.conflicts, 3);
      assert.equal(result.imported, 3);
      const { events } = peer.inspect();
      assert.deepEqual(events.filter(e => e.task_id === 'skew').map(e => e.received_at),
        ['2099-01-01T00:00:00.000Z', '2001-01-01T00:00:00.000Z']);
      assert.ok(events.some(e => e.task_id === 'healthy'));
      assert.deepEqual(events.filter(e => !['healthy', 'skew'].includes(e.task_id)), peer === a ? source.events : []);
    }
  });

  test('retention keeps a live child’s old ancestors, while tightened policy and local credentials block whole components', async t => {
    const f = fixture(t);
    const a = await f.peer('private'), b = await f.peer('recipient');
    await a.start('--session-trace');
    await a.add('past');
    await a.add('ancestor');
    await a.add('active', 0, { parent_task: 'ancestor', detail: 'Verified notes', files: ['src/app.rs'] });
    await a.add('hidden', 0, { project: 'Private', detail: 'CANARY hidden' });
    await a.add('dependent', 0, { project: 'Private', parent_task: 'hidden' });
    await a.add('unverified', 0, { text: '[unverified] draft' });
    await a.add('resource', 0, { text: 'read.token' });
    await a.policy(project, { retention_days: 1 });
    await a.policy('Private', { allow_detail: false });
    await a.stop();
    a.inspect(db => db.exec("UPDATE events SET received_at='2001-01-01T00:00:00.001Z' " +
      "WHERE task_id IN ('past', 'ancestor')"));
    const untouched = a.inspect();
    await a.init();
    const report = await a.sync(['push']);
    assert.equal(report.policy_blocked, 3);
    assert.equal(report.exported, 2);
    assert.equal(report.skipped, 1);
    assert.deepEqual(a.inspect(), untouched);
    const keys = ['read', 'report', 'session', 'admin'].map(scope => readToken(a.dataDir, scope));
    const objects = f.git(['cat-file', '--batch-all-objects', '--batch']);
    const config = read(join(a.vault, 'generations', a.state().active_generation, 'config'));
    const output = [objects, config, JSON.stringify(report), f.git(['log', '--all', '--format=full']),
      ...readdirSync(a.dataDir).filter(path => path.endsWith('.log')).map(path => read(a.file(path)))].join('\n');
    for (const value of [...keys, 'CANARY', 'read.token', '[unverified]', a.dataDir, a.workspace, a.state().owner_id]) {
      assert.ok(!output.includes(value));
    }
    await b.start('--session-trace');
    await b.policy(project, { allow_files: false });
    await b.init();
    assert.equal((await b.sync(['pull'])).policy_blocked, 1);
    assert.deepEqual(await b.client.list(), []);
    await b.policy(project, { allow_files: true });
    assert.equal((await b.sync(['pull'])).imported, 2);
    assert.equal((await b.client.get('ancestor')).started_at, '2001-01-01T00:00:00.001Z');
    assert.equal((await b.client.get('active')).events[0].detail, 'Verified notes');
    const legacy = randomBytes(32).toString('hex');
    write(b.file('write.token'), legacy);
    const forbidden = ['read', 'report', 'admin', 'session'].map(scope => readToken(b.dataDir, scope));
    forbidden.push(legacy, 'sk-' + 'A'.repeat(48));
    f.commit([...forbidden.map((text, i) => segment([record('unsafe-' + i, 1, date, { text })])),
      segment([record('public')])], f.head());
    const imported = await b.sync(['pull']);
    assert.equal(imported.policy_blocked, forbidden.length);
    assert.equal(imported.imported, 1);
    assert.equal((await b.client.list()).length, 3);
    await b.stop();
  });

  test('Codex, Claude Code and agy share handoffs and advisories but require independent recall grants', async t => {
    const f = fixture(t);
    const a = await f.peer('codex'), b = await f.peer('claude'), c = await f.peer('agy');
    await a.start('--enable-recall');
    await a.init();
    await a.add('earlier');
    await a.add('earlier', 1, { type: 'decision', outcome: 'dropped' });
    await a.add('target');
    await a.add('target', 1, { type: 'decision', text: 'Use a queue' });
    await a.add('target', 2, { type: 'problem', parent_id: 'e2', text: 'Retry queue exceeded latency target' });
    await a.add('target', 3, { type: 'method', parent_id: 'e3', text: 'Batch item reads' });
    await a.add('target', 4, { type: 'resolve', ref: 'e3', parent_id: 'e4',
      evidence: 'p95 below 300 ms', text: 'Reduced round trips' });
    await a.add('target', 5, { type: 'problem', parent_id: 'e2', text: 'New blocker' });
    const grant = { op: 'grant', project };
    const recall = p => p.api('recall', { query: 'retry queue' }, 'read');
    await a.api('privacy/recall', grant);
    const reference = await recall(a);
    assert.ok(reference.items.some(item => item.kind === 'resolution'));
    await a.sync(['push']);
    const brief = p => p.cli('resume', 'target', '--compact', '--json').then(JSON.parse);
    const source = await brief(a);
    assert.equal(source.project_dead_ends.items[0].dropped.event_id, 'e2');
    assert.equal(source.decision_reviews.items[0].seq, 2);
    for (const p of [b, c]) {
      await p.start('--enable-recall');
      await p.init();
      await p.sync(['pull']);
      assert.deepEqual((await recall(p)).items, []);
      assert.ok(!json(p.file('privacy.json')).recall);
      assert.ok(!existsSync(join(p.workspace, '.sitrepd', 'current.json')));
      assert.ok(!existsSync(p.file('session-links.sqlite')));
      const local = await brief(p);
      for (const key of ['base_version', 'updated_at', 'project_dead_ends', 'decision_reviews', 'resolved_problems']) {
        assert.deepEqual(local[key], source[key]);
      }
      const client = new Client({ name: p.name, version: '1' });
      try {
        await client.connect(new StdioClientTransport({ command: executable,
          args: ['mcp', ...p.target], cwd: p.workspace, env: p.cliOptions().env }));
        const result = await client.callTool({ name: 'get_handoff', arguments: { task_id: 'target' } });
        assert.equal(result.isError, false);
        assert.deepEqual(result.structuredContent, local);
      } finally { await client.close(); }
      await p.api('privacy/recall', grant);
      assert.deepEqual((await recall(p)).items, reference.items);
      assert.notEqual(json(p.file('privacy.json')).recall.database_id, json(a.file('privacy.json')).recall.database_id);
      await p.add('target', local.base_version, { actor: p.name, text: 'Checked latest results' });
      await p.sync(['push']);
      assert.equal((await a.sync(['pull'])).imported, 1);
      assert.equal((await a.client.get('target')).last_event.actor, p.name);
      Object.assign(source, await brief(a));
      await p.stop();
    }
    await a.stop();
  });

  test('outbox is never exported and explicit flush waits for acknowledged delivery', async t => {
    const f = fixture(t);
    const p = await f.peer('queue');
    await p.start();
    await p.add('active');
    await p.init();
    const { database_id } = await (await admin(t, p)).index();
    const state = await p.client.get('active');
    const outbox = dir(p.file('outbox'));
    const guard = Buffer.alloc(8);
    guard.writeBigUInt64LE(1n);
    write(join(outbox, 'guard'), guard);
    const entry = {
      v: 1, created_ms: Date.now(), order: 1, port: p.port,
      workspace: digest(windows ? p.workspace.toLowerCase() : p.workspace), database: database_id,
      event: event('active', 1), automatic: true, blocked: null,
      anchor: digest(JSON.stringify([state.started_at, state.goal, state.project, state.subtopic])),
    };
    write(join(outbox, '1'.repeat(32) + '.json'), JSON.stringify(entry));
    assert.equal((await p.sync(['status'])).outbox_pending, 1);
    for (const command of ['push', 'run']) {
      assert.equal((await p.fails([command], 'OUTBOX_PENDING')).outbox_pending, 1);
    }
    assert.equal(f.git(['for-each-ref']), '');
    const report = await p.sync(['push', '--flush', '--workspace', p.workspace]);
    assert.equal(report.outbox_pending, 0);
    assert.equal((await p.client.get('active')).version, 2);
    assert.equal(report.exported, 2);
    assert.equal((await p.sync(['status'])).outbox_pending, 0);
    await p.stop();
  });


  function wipe(p) {
    p.inspect(db => db.exec('BEGIN IMMEDIATE; DELETE FROM events; DELETE FROM tasks; COMMIT;'));
  }

  test('purge and same-database resets require explicit recovery and restore the complete fast-forwarded tree', async t => {
    const f = fixture(t);
    const p = await f.peer('purge');
    const original = f.seed(segment([record('timeline')]));
    await p.init();
    await p.sync(['pull']);
    const first = p.seal();
    const generation = p.state().active_generation;
    await p.cli('purge-history', '--confirm', ...p.target);
    assert.equal(existsSync(p.file('sitrepd.sqlite')), false);
    for (const command of ['status', 'run', 'push', 'pull']) await p.fails([command], 'HISTORY_RESET_DETECTED');
    assert.deepEqual(p.seal(), first);
    assert.equal((await p.sync(['pull', '--restore'])).imported, 1);
    assert.equal(p.state().active_generation, generation);
    wipe(p);
    await p.fails(['run'], 'HISTORY_RESET_DETECTED');
    const second = f.commit([segment([record('timeline', 2)])], original);
    const third = f.commit([segment([record('timeline', 3)])], second);
    assert.equal((await p.sync(['pull', '--restore'])).imported, 3);
    assert.equal(p.state().last_verified_commit, third);
    assert.deepEqual(p.inspect().events.map(e => e.seq), [1, 2, 3]);
    const seal = p.seal();
    f.git(['update-ref', branch, original, third]);
    await p.fails(['pull'], 'REMOTE_HISTORY_CHANGED');
    assert.deepEqual(p.seal(), seal);
    f.git(['update-ref', branch, third, original]);
    const removed = f.paths().find(path => path.endsWith('.ndjson'));
    const deleted = f.commit([[removed, null]], third);
    await p.fails(['pull'], 'REMOTE_HISTORY_CHANGED');
    assert.deepEqual(p.seal(), seal);
    f.git(['update-ref', branch, third, deleted]);
    wipe(p);
    await p.fails(['status'], 'HISTORY_RESET_DETECTED');
    await p.sync(['push', '--adopt-database']);
    assert.equal(p.inspect().events.length, 0);
    assert.equal(f.head(), third);
    assert.equal((await p.sync(['status'])).pending_import, 3);
  });

  test('an interrupted commit with no fork stays unconfirmed and pins the candidate until explicit recovery', async t => {
    const f = fixture(t);
    const p = await f.peer('unknown');
    f.seed(segment([record('pending')]));
    await p.init();
    const end = await p.pause(['pull'], 'Attempting:0');
    await p.fails(['push'], 'SYNC_BUSY');
    await end();
    const intent = json(p.file('sync.intent'));
    assert.equal(intent.components[0].state, 'Attempting');
    for (const command of ['status', 'push', 'run', 'pull']) {
      await p.fails([command], 'SYNC_COMMIT_UNCONFIRMED');
      assert.deepEqual(json(p.file('sync.intent')), intent);
      assert.deepEqual(p.generations(), [intent.target_gen]);
      assert.equal(p.inspect().events.length, 0);
    }
    await p.sync(['pull', '--restore']);
    assert.equal(p.inspect().events.length, 1);
    assert.equal(existsSync(p.file('sync.intent')), false);
  });

  test('a divergent intermediate local sequence proves an interrupted component was never applied', async t => {
    const f = fixture(t);
    const p = await f.peer('fork');
    const first = f.seed(segment([record('branch')]));
    await p.init();
    await p.sync(['pull']);
    const original = p.seal();
    f.commit([segment([record('branch', 2), record('branch', 3)])], first);
    await (await p.pause(['pull'], 'Attempting:0'))();
    await p.start();
    await p.add('branch', 1, { text: 'Local continuation' });
    await p.add('independent');
    const status = await p.sync(['status']);
    assert.ok(status.conflicts >= 1);
    assert.equal(existsSync(p.file('sync.intent')), false);
    assert.deepEqual(p.seal(), original);
    assert.deepEqual(p.generations(), [p.state().active_generation]);
    assert.equal((await p.sync(['run'])).exported, 1);
    assert.equal((await p.client.get('branch')).version, 2);
    assert.ok(f.paths().some(path => path.includes(digest('independent'))));
    await p.stop();
  });

  test('interruption after commit recovers just the applied prefix and preserves newer concurrent reports', async t => {
    const f = fixture(t);
    const p = await f.peer('committed');
    f.seed(segment([record('a')]), segment([record('b')]));
    await p.init();
    await p.start();
    await (await p.pause(['pull'], 'Committed:0'))();
    const intent = json(p.file('sync.intent'));
    assert.deepEqual(intent.components.map(c => c.state), ['Committed', 'Pending']);
    await p.add('a', 1, { text: 'After remote transaction' });
    const checkpoint = read(p.file('sync.json'));
    const journal = read(p.file('sync.intent'));
    const preview = await p.sync(['status', '--dry-run']);
    assert.equal(preview.active_generation, intent.target_gen);
    assert.equal(preview.last_verified_commit, intent.target_commit);
    assert.equal(preview.pending_export, 1);
    assert.equal(preview.pending_import, 1);
    assert.equal(read(p.file('sync.json')), checkpoint);
    assert.equal(read(p.file('sync.intent')), journal);
    await p.sync(['status']);
    assert.deepEqual(p.state().local_watermarks, { a: 1 });
    assert.equal(p.state().active_generation, intent.target_gen);
    assert.equal(existsSync(p.file('sync.intent')), false);
    assert.equal((await p.sync(['pull'])).imported, 1);
    assert.equal((await p.client.get('a')).version, 2);
    assert.equal((await p.client.get('b')).version, 1);
    await p.stop();
  });

  test('a committed component wiped to its exact old height is a reset, even when that height was zero', async t => {
    const f = fixture(t);
    const p = await f.peer('rewound');
    const first = f.seed(segment([record('a')]));
    await p.init();
    for (const pre of [0, 1]) {
      const previous = pre && p.inspect();
      if (pre) f.commit([segment([record('a', 2)])], first);
      await (await p.pause(['pull'], 'Committed:0'))();
      const intent = json(p.file('sync.intent'));
      assert.equal(intent.components[0].state, 'Committed');
      assert.equal(p.inspect().events.length, pre + 1);
      wipe(p);
      if (pre) {
        p.inspect(db => {
          const task = previous.tasks[0], row = previous.events[0];
          db.prepare('INSERT INTO tasks VALUES(?,?,?)').run(task.task_id, task.updated_at, task.snapshot);
          db.prepare('INSERT INTO events VALUES(?,?,?,?,?)').run(row.task_id, row.seq, row.event_id, row.received_at, row.payload);
        });
      }
      await p.fails(['status'], 'HISTORY_RESET_DETECTED');
      await p.fails(['run'], 'HISTORY_RESET_DETECTED');
      await p.fails(['pull', '--restore'], 'SYNC_ROLLED_BACK', { SITREPD_TEST_SYNC_ROLLBACK: 'all' }, debug);
      await p.fails(['status'], 'HISTORY_RESET_DETECTED');
      assert.deepEqual(json(p.file('sync.intent')), intent);
      assert.ok(p.generations().includes(intent.target_gen));
      assert.equal((await p.sync(['pull', '--restore'])).imported, 1);
      assert.equal(existsSync(p.file('sync.intent')), false);
    }
  });

  test('zero commits leave both checkpoints untouched, partial rollback advances only successful components', async t => {
    const f = fixture(t);
    const p = await f.peer('rollback');
    const first = f.seed(segment([record('previous')]));
    await p.init();
    await p.sync(['pull']);
    const generation = p.state().active_generation;
    f.commit([segment([record('a')]), segment([record('b')])], first);
    for (const same of [false, true]) {
      const args = same ? ['pull', '--restore'] : ['pull'];
      if (same) wipe(p);
      const old = p.seal();
      await p.fails(args, 'SYNC_ROLLED_BACK', { SITREPD_TEST_SYNC_ROLLBACK: 'all' }, debug);
      assert.deepEqual(p.seal(), old);
      assert.deepEqual(p.generations(), [p.state().active_generation]);
      assert.ok(!existsSync(p.file('sync.intent')));
      const before = p.state().active_generation;
      const partial = await p.sync(args, { SITREPD_TEST_SYNC_ROLLBACK: '1' }, debug);
      assert.equal(partial.rolled_back, 1);
      assert.equal(p.state().active_generation === before, same);
      assert.notEqual(p.state().active_generation, generation);
      assert.equal(p.state().local_watermarks.a, 1);
      assert.equal(p.state().local_watermarks.b ?? 0, 0);
      assert.ok(!existsSync(p.file('sync.intent')));
      const pending = await p.sync(['status']);
      assert.equal(pending.pending_import, 1);
      assert.equal((await p.sync(['pull'])).imported, 1);
      assert.deepEqual(p.state().local_watermarks, { previous: 1, a: 1, b: 1 });
    }
  });

  test('an unaudited lease winner cannot be overwritten and run imports it on a single retry', async t => {
    const f = fixture(t);
    const p = await f.peer('writer');
    await p.start();
    await p.add('mine');
    await p.init();
    const first = f.seed(segment([record('initial')]));
    const resume = await p.pause(['push'], 'BeforePush:0');
    const second = f.commit([segment([record('other')])], first);
    const failed = await resume(false, 1);
    assert.equal(failed.error, 'LEASE_RACE');
    assert.equal(f.head(), second);
    const retry = await p.pause(['run'], 'BeforePush:0');
    const third = f.commit([segment([record('last')])], second);
    const done = await retry(false);
    assert.equal(done.exported, 1);
    assert.equal(f.git(['rev-parse', 'main^']).trim(), third);
    assert.equal(f.paths().length, 5);
    assert.equal((await p.client.get('last')).version, 1);
    await p.stop();
  });

  test('failed push after a committed pull reports durable partial completion and safely retries', async t => {
    const f = fixture(t);
    const p = await f.peer('retry');
    await p.start();
    await p.add('mine');
    await p.init();
    const first = f.seed(segment([record('remote')]));
    const resume = await p.pause(['run'], 'BeforePush:0');
    assert.equal((await p.client.get('remote')).version, 1);
    const moved = join(f.root, 'temporarily-offline');
    renameSync(f.remote, moved);
    const failed = await resume(false, 1);
    assert.equal(failed.error, 'REMOTE_PUSH_FAILED');
    assert.equal(failed.local_committed, true);
    assert.equal(failed.push_pending, true);
    renameSync(moved, f.remote);
    assert.equal(f.head(), first);
    assert.equal(p.state().last_verified_commit, first);
    const done = await p.sync(['run']);
    assert.equal(done.imported, 0);
    assert.equal(done.exported, 1);
    await p.stop();
  });

  test('run preserves remote history errors on retry and local checkpoint errors after publication', async t => {
    const f = fixture(t);
    const p = await f.peer('partial');
    await p.start();
    await p.add('mine');
    await p.init();
    const original = f.seed(segment([record('theirs')]));
    const retry = await p.pause(['run'], 'BeforePush:0');
    const divergent = f.seed(segment([record('divergent')]));
    const rejected = await retry(false, 1);
    assert.equal(rejected.error, 'REMOTE_HISTORY_CHANGED');
    assert.equal(rejected.local_committed, true);
    assert.equal(rejected.push_pending, true);
    assert.equal(f.head(), divergent);
    f.commit([segment([record('further')])], original);
    const published = await p.pause(['run'], 'AfterPush:0');
    const config = p.file('sync.json');
    const saved = p.file('saved-config');
    renameSync(config, saved);
    dir(config);
    const failed = await published(false, 1);
    assert.equal(failed.error, 'SYNC_CHECKPOINT_FAILED');
    assert.equal(failed.local_committed, true);
    assert.equal(failed.push_pending, false);
    assert.equal(failed.exported, 1);
    assert.ok(f.paths().some(path => path.includes(digest('mine'))));
    rmSync(config, { recursive: true });
    renameSync(saved, config);
    const head = f.head();
    assert.equal((await p.sync(['run'])).exported, 0);
    assert.equal(f.head(), head);
    await p.stop();
  });

  test('single remote checks block extra push destinations, insteadOf and pushInsteadOf before transmission', async t => {
    const f = fixture(t);
    const p = await f.peer('urls');
    await p.init();
    f.seed(segment([record('a')]));
    await p.sync(['pull']);
    const before = p.seal();
    const extra = 'ssh://invalid.invalid/CANARY';
    for (const setting of ['remote.origin.pushurl', 'url.' + extra + '.insteadOf', 'url.' + extra + '.pushInsteadOf']) {
      if (setting === 'remote.origin.pushurl') {
        f.config(setting, f.remote);
        f.config(setting, extra);
      } else f.config(setting, f.remote);
      await p.fails(['pull'], 'REMOTE_URL_MISMATCH');
      assert.deepEqual(p.seal(), before);
      assert.deepEqual(p.generations(), [p.state().active_generation]);
      f.git(['config', '--global', '--unset-all', setting]);
    }
    const local = join(p.vault, 'generations', p.state().active_generation, 'config');
    const original = read(local);
    for (const unsafe of ['[alias]\n  log = !echo CANARY', '[filter "bad"]\n  clean = echo CANARY',
      '[remote "origin"]\n  vcs = CANARY', '[core]\n  sshCommand = CANARY']) {
      write(local, original + unsafe + '\n');
      await p.fails(['status'], ['REMOTE_URL_MISMATCH', 'VAULT_INVALID']);
      write(local, original);
    }
    assert.deepEqual(p.seal(), before);
  });


  async function listen(t, server) {
    const sockets = new Set();
    server.on('connection', socket => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.on('error', () => {});
    });
    server.listen(0, host);
    await once(server, 'listening');
    server.unref();
    t.after(() => {
      for (const socket of sockets) socket.destroy();
      server.close();
    });
    assert.notEqual(server.address().port, 4317);
    return server.address().port;
  }

  function assertQuiet(log) {
    assert.ok(log.length > 0);
    for (const line of log.trim().split('\n')) {
      assert.match(line, /^0:never:never::::(get|store|erase|ssh)$/);
    }
  }

  function logEnvironment(path, operation) {
    return 'echo "$GIT_TERMINAL_PROMPT:$GCM_INTERACTIVE:$SSH_ASKPASS_REQUIRE:$GIT_ASKPASS:$SSH_ASKPASS:' +
      '$(git config --get core.askPass):' + operation + '" >> ' + shell(path);
  }

  test('D2 HTTPS uses CONNECT despite NO_PROXY and global remote.origin.proxy, with real credential.helper', async t => {
    const f = fixture(t);
    const p = await f.peer('https');
    const key = join(f.root, 'key.pem'), cert = join(f.root, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-keyout', key, '-out', cert], { ...f.options, stdio: 'pipe' });
    let denied = false;
    let oversized = false;
    let sent = 0;
    let authorized = 0;
    // Serve smart HTTP from the fixture's bare repository. TLS and
    // credential negotiation use the host Git client, never a public host.
    const tls = secureServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
      if (denied || req.headers.authorization !== 'Basic ' + Buffer.from('alice:sample').toString('base64')) {
        res.writeHead(401, { 'www-authenticate': 'Basic realm="fixture"' }).end();
        return;
      }
      authorized++;
      if (oversized) {
        // Count the HTTP chunk extensions on the wire. The decoded response
        // stays small enough that Git's memory limit cannot trip first.
        const socket = res.socket;
        const frame = '40;sample=' + 'x'.repeat(1970) + '\r\n' + 'A'.repeat(64) + '\r\n';
        const chunk = Buffer.from(frame.repeat(32));
        res.writeHead(200, { 'content-type': 'application/x-git-upload-pack-advertisement',
          'transfer-encoding': 'chunked' });
        res.flushHeaders();
        function stream() {
          while (!socket.destroyed && sent < 100 * MiB) {
            sent += chunk.length;
            if (!socket.write(chunk)) return socket.once('drain', stream);
          }
          if (!socket.destroyed) res.end();
        }
        stream();
        return;
      }
      const url = new URL(req.url, 'https://localhost');
      const body = await buffer(req);
      const env = { ...f.env, GIT_PROJECT_ROOT: f.root, GIT_HTTP_EXPORT_ALL: '1', REMOTE_USER: 'alice',
        REQUEST_METHOD: req.method, PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: req.headers['content-type'] || '', CONTENT_LENGTH: String(body.length),
        HTTP_GIT_PROTOCOL: req.headers['git-protocol'] || '' };
      const response = spawnSync('git', ['http-backend'], { ...f.options, env, input: body });
      const boundary = response.stdout.indexOf('\r\n\r\n');
      if (response.status !== 0 || boundary < 0) return res.writeHead(500).end();
      for (const line of response.stdout.subarray(0, boundary).toString().split('\r\n')) {
        const i = line.indexOf(':');
        if (line.startsWith('Status:')) res.statusCode = Number.parseInt(line.slice(i + 1));
        else res.setHeader(line.slice(0, i), line.slice(i + 1).trim());
      }
      res.end(response.stdout.subarray(boundary + 4));
    });
    const port = await listen(t, tls);
    const proxy = createServer();
    const tunnels = [];
    proxy.on('connect', (req, socket, head) => {
      tunnels.push(req.url);
      if (req.url !== host + ':' + port) return socket.destroy();
      const upstream = connect(port, host, () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        upstream.write(head);
        socket.pipe(upstream).pipe(socket);
      });
      upstream.once('error', () => socket.destroy());
      socket.once('close', () => upstream.destroy());
    });
    const proxyPort = await listen(t, proxy);
    const log = join(f.root, 'calls');
    const effective = join(f.root, 'effective-proxy');
    const asked = join(f.root, 'prompt');
    f.config('core.askPass', 'echo CANARY >> ' + shell(asked));
    f.config('credential.helper', '!f() { git config --get remote.origin.proxy >> ' + shell(effective) +
      '; ' + logEnvironment(log, '$1') +
      '; if test "$1" = get; then echo username=alice; echo password=sample; fi; }; f');
    f.config('http.sslVerify', 'false');
    f.config('remote.origin.proxy', 'http://' + host + ':' + proxyPort);
    const env = { NO_PROXY: '*', no_proxy: '*', GIT_ASKPASS: 'CANARY', SSH_ASKPASS: 'CANARY' };
    await p.sync(['init', '--vault', p.vault, '--remote', 'https://' + host + ':' + port + '/private.git'], env);
    assert.equal(tunnels.length, 0);
    f.seed(segment([record('https-task')]));
    assert.equal((await p.sync(['pull'], env)).imported, 1);
    assert.ok(tunnels.length && tunnels.every(target => target === host + ':' + port));
    for (const url of read(effective).trim().split(/\r?\n/)) {
      assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.notEqual(Number(new URL(url).port), proxyPort);
    }
    assert.ok(authorized >= 2);
    assert.match(read(log), /:get\n/);
    assertQuiet(read(log));
    const used = tunnels.length;
    f.git(['config', '--global', '--unset-all', 'remote.origin.proxy']);
    const excluded = { ...env, HTTPS_PROXY: 'http://' + host + ':' + proxyPort };
    assert.equal((await p.sync(['pull'], excluded)).imported, 0);
    assert.equal(tunnels.length, used);
    const before = p.seal();
    denied = true;
    await p.fails(['pull', '--non-interactive'], ['REMOTE_FETCH_FAILED', 'GIT_FAILED'], env);
    assertQuiet(read(log));
    assert.ok(!existsSync(asked));
    denied = false;
    oversized = true;
    const limit = await p.fails(['pull'], undefined, excluded);
    assert.equal(tunnels.length, used);
    assert.equal(limit.error, 'VAULT_BUDGET_EXCEEDED', 'meter stopped after sending ' + sent + ' bytes with ' + limit.error);
    assert.ok(sent >= 95 * MiB);
    assert.deepEqual(p.seal(), before);
    assert.deepEqual(p.generations(), [p.state().active_generation]);
  });

  async function sshFixture(t) {
    const f = fixture(t);
    const p = await f.peer('ssh');
    const wrapper = join(f.root, 'ssh-wrapper');
    const order = join(f.root, 'order');
    const quiet = join(f.root, 'environment');
    const script = code => writeFileSync(wrapper, '#!/bin/sh\n' + code + '\n', { mode: 0o700 });
    // The wrapper substitutes a local upload-pack for an SSH server, leaving
    // the actual Git transport, proxy process and signed receipt intact.
    let incoming = 0;
    let serve = socket => {
      const child = spawn('git', ['upload-pack', f.remote],
        { ...f.options, env: { ...f.env, GIT_PROTOCOL: 'version=2' } });
      child.stdin.on('error', () => {});
      child.stderr.resume();
      socket.pipe(child.stdin);
      child.stdout.pipe(socket);
      socket.once('close', () => { if (child.exitCode === null) child.kill(); });
    };
    const port = await listen(t, tcpServer({ allowHalfOpen: true }, socket => { incoming++; serve(socket); }));
    const remote = 'ssh://git@' + host + ':' + port + '/private.git';
    const env = { GIT_SSH_COMMAND: shell(wrapper) + ' -o ControlMaster=yes -o ProxyJump=example.invalid' };
    const useMeter = (suffix = '') => script([
      logEnvironment(quiet, 'ssh'),
      'printf "%s\\n" "$@" > ' + shell(order),
      'test "$2" = ControlMaster=no && test "$4" = ControlPath=none && test "$8" = BatchMode=yes || exit 8',
      'command=$(printf "%s" "$6" | sed "s/^ProxyCommand=//;s/%h/' + host + '/;s/%p/' + port + '/")',
      'exec sh -c "$command"' + suffix,
    ].join('\n'));
    useMeter();
    await p.sync(['init', '--vault', p.vault, '--remote', remote], env);
    assert.equal(incoming, 0);
    return { f, p, env, order, quiet, script, useMeter, connections: () => incoming,
      server: fn => { serve = fn; } };
  }

  test('OpenSSH resolves the configured alias and port before the meter accepts a connection', async t => {
    const f = fixture(t);
    const p = await f.peer('alias');
    const config = join(f.root, 'client settings');
    const banners = [];
    const port = await listen(t, tcpServer(socket => {
      socket.setTimeout(5000, () => socket.destroy());
      let banner = '';
      socket.on('data', data => {
        banner += data.toString();
        if (!banner.includes('\n')) return;
        banners.push(banner);
        socket.pause();
        // End at identification, before any credentials or host keys.
        socket.end('Unavailable\r\n');
      });
    }));
    write(config, 'Host vault-alias.invalid\n  HostName 127.0.0.1\n  Port ' + port + '\n  ConnectTimeout 5\n');
    const env = { GIT_SSH_COMMAND: 'ssh -F ' + shell(config) };
    // Native OpenSSH on Windows requires this even with an explicit -F.
    if (windows) env.ProgramData = f.root;
    await p.sync(['init', '--vault', p.vault, '--remote', 'git@vault-alias.invalid:team/private.git'], env);
    assert.deepEqual(banners, []);
    await p.fails(['pull'], 'REMOTE_FETCH_FAILED', env);
    assert.equal(banners.length, 1);
    assert.match(banners[0], /^SSH-2\.0-OpenSSH/);
    const home = dir(join(f.root, 'home with spaces'));
    write(join(home, 'ssh-config'), read(config));
    if (windows) {
      const root = join(f.git(['--exec-path']).trim(), '..', '..', '..');
      if (existsSync(join(root, 'cmd', 'git.exe')) && existsSync(join(root, 'usr', 'bin', 'ssh.exe'))) {
        write(join(dir(join(home, '.ssh')), 'config'), read(config));
        const before = banners.length;
        await p.fails(['pull'], 'REMOTE_FETCH_FAILED', {
          PATH: join(root, 'cmd'), HOME: home, USERPROFILE: f.root, ProgramData: f.root,
        });
        assert.equal(banners.length, before + 1);
        assert.match(banners.at(-1), /^SSH-2\.0-OpenSSH/);
      }
    }
    f.config('core.sshCommand', 'ssh -F ~/ssh-config');
    for (const command of ['ssh -F ~/ssh-config', 'ssh -F ~/ssh-config -o IdentityFile=~/.ssh/id_ed25519', '']) {
      const before = banners.length;
      await p.fails(['pull'], 'REMOTE_FETCH_FAILED', { ...env, HOME: home, GIT_SSH_COMMAND: command });
      assert.equal(banners.length, before + 1);
      assert.match(banners.at(-1), /^SSH-2\.0-OpenSSH/);
    }
    assert.deepEqual(p.generations(), []);
  });

  test('D2 SSH honors first-match options, enforces a meter receipt and cuts excess raw bytes', async t => {
    const { f, p, env, order, quiet, script, useMeter, connections, server } = await sshFixture(t);
    f.seed(segment([record('ssh-task')]));
    assert.equal((await p.sync(['pull'], env)).imported, 1);
    assert.equal(connections(), 1);
    const args = read(order).trim().split('\n');
    assert.deepEqual(args.slice(0, 5), ['-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o']);
    assert.match(args[5], /^ProxyCommand=.* sync --internal-tcp-meter %h %p$/);
    assert.deepEqual(args.slice(6, 12), ['-o', 'BatchMode=yes', '-o', 'ControlMaster=yes', '-o', 'ProxyJump=example.invalid']);
    assertQuiet(read(quiet));
    const before = p.seal();
    script('exec git upload-pack ' + shell(f.remote));
    await p.fails(['pull'], 'GIT_FAILED', env);
    assert.equal(connections(), 1);
    useMeter(' 2>/dev/null');
    assert.equal((await p.sync(['pull'], env)).imported, 0);
    assert.equal(connections(), 2);
    server(socket => socket.end());
    await p.fails(['pull'], 'REMOTE_FETCH_FAILED', env);
    useMeter(' > /dev/null');
    let sent = 0;
    server(socket => {
      const block = Buffer.alloc(64 * 1024, 42);
      function flood() {
        while (!socket.destroyed && sent < 110 * MiB) {
          sent += block.length;
          if (!socket.write(block)) return socket.once('drain', flood);
        }
        socket.end();
      }
      flood();
    });
    await p.fails(['pull'], 'VAULT_BUDGET_EXCEEDED', env);
    assert.ok(sent > 96 * MiB);
    assert.deepEqual(p.seal(), before);
    assert.deepEqual(p.generations(), [p.state().active_generation]);
  });

  test('timeouts, diagnostic floods and oversized candidate directories kill helper descendants and close pipes', async t => {
    const { f, p, env, script } = await sshFixture(t);
    const childPath = join(f.root, 'sleeper.cjs');
    const pidFile = join(f.root, 'child.pid');
    write(childPath, [
      "const fs = require('node:fs');",
      'fs.writeFileSync(process.argv[2], String(process.pid));',
      'if (process.argv[3] === "disk") {',
      '  fs.writeFileSync("fixture-a", ""); fs.writeFileSync("fixture-b", "");',
      '  fs.truncateSync("fixture-a", 67 * 1024 ** 2); fs.truncateSync("fixture-b", 67 * 1024 ** 2);',
      '}',
      'if (process.argv[3] === "log") process.stderr.write(Buffer.alloc(5 * 1024 ** 2, 65));',
      'setTimeout(() => process.exit(0), 30_000);',
    ].join('\n'));
    for (const mode of ['timeout', 'log', 'disk']) {
      script(shell(process.execPath) + ' --jitless ' + shell(childPath) + ' ' + shell(pidFile) + ' ' + mode + ' &\nwait');
      await p.fails(['pull'], mode === 'timeout' ? 'GIT_TIMEOUT' : 'VAULT_BUDGET_EXCEEDED',
        { ...env, SITREPD_TEST_GIT_TIMEOUT_MS: mode === 'timeout' ? '3000' : '15000' }, debug);
      const pid = Number(read(pidFile));
      assert.ok(Number.isInteger(pid) && pid > 0);
      const live = () => {
        try { process.kill(pid, 0); } catch (error) {
          if (error.code === 'ESRCH') return false;
          throw error;
        }
        if (windows) return true;
        const child = spawnSync('ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8' });
        if (child.error) throw child.error;
        assert.ok(child.status === 0 || child.status === 1, child.stderr);
        return child.status === 0 && !child.stdout.trim().startsWith('Z');
      };
      for (let attempts = 0; attempts < 50 && live(); attempts++) await delay(50);
      assert.equal(live(), false);
      assert.deepEqual(p.generations(), []);
      rmSync(pidFile);
    }
  });


  test('a tree cannot act as the first verified branch commit', async t => {
    const f = fixture(t);
    const p = await f.peer('noncommit');
    f.seed(segment([record('untrusted')]));
    const tree = f.git(['rev-parse', branch + '^{tree}']).trim();
    write(join(f.remote, 'refs', 'heads', 'main'), tree + '\n');
    await p.init();
    // Some Git versions refuse the ref during fetch, before the local audit.
    await p.fails(['pull'], ['REMOTE_FETCH_FAILED', 'VAULT_INVALID']);
    assert.equal(p.state().last_verified_commit, null);
    assert.deepEqual(p.generations(), []);
    assert.deepEqual(p.inspect().events, []);
  });

  test('segment keys, sequence ranges, raw digest and canonical bytes reject tampering without changing the active generation', async t => {
    const f = fixture(t);
    const p = await f.peer('audit');
    const first = f.seed(segment([record('trusted')]));
    await p.init();
    await p.sync(['pull']);
    const before = p.seal();
    const local = p.inspect();
    const rows = [record('new')];
    const [path, data] = segment(rows);
    const bad = [
      [path.replace('/' + digest('new').slice(0, 2) + '/', '/ff/'), data],
      [path.replace('0000000001-0000000001', '0000000001-0000000002'), data],
      [path.replace(digest(data).slice(0, 16), '0'.repeat(16)), data],
      segment(rows, data.replaceAll('new', 'not-the-same-task')),
      segment(rows, data.replace('"actor":', '"actor":"other","actor":')),
      segment(rows, data.replace('\n', '\r\n')),
      segment(rows, data.replace('"text":', '"nested":[[[[[]]]]],"text":')),
      segment(rows, data.replace('.000Z', 'Z')),
      segment(rows, data.replace('"seq":1', '"seq":1.0')),
      [path, data, '100755'], [path, 'target', '120000'], [path, first, '160000'],
      ['.gitattributes', '* text eol=crlf\n'], ['MANIFEST.json', manifest],
    ];
    for (const [index, entry] of bad.entries()) {
      f.commit([entry], first);
      if (entry[0] === 'MANIFEST.json') {
        assert.deepEqual(f.paths().filter(p => p.toLowerCase() === 'manifest.json'), ['MANIFEST.json', 'manifest.json']);
      }
      // Each offline probe needs an unused port, even late in this loop.
      try { await p.fails(['pull'], 'VAULT_INVALID', { SITREPD_PORT: String(await freePort()) }); }
      catch (error) { throw new Error('Invalid tree case ' + index + ': ' + error.message, { cause: error }); }
      assert.deepEqual(p.generations(), [p.state().active_generation]);
      assert.ok(!existsSync(p.file('sync.intent')));
      assert.deepEqual(p.seal(), before);
      assert.deepEqual(p.inspect(), local);
    }
  });

  test('TOCTOU replacement of owner or generation roots prevents an already planned push', async t => {
    const f = fixture(t);
    const p = await f.peer('replacement');
    await p.start();
    await p.add('private');
    await p.stop();
    await p.init();
    const owner = join(p.vault, 'owner.json');
    const original = read(owner);
    const ready = await p.pause(['push'], 'BeforePush:0');
    write(owner, JSON.stringify({ ...JSON.parse(original), owner_proof: '0'.repeat(64) }));
    assert.equal((await ready(false, 1)).error, 'VAULT_ALREADY_BOUND');
    assert.equal(f.git(['for-each-ref']), '');
    write(owner, original);
    const resume = await p.pause(['push'], 'BeforePush:0');
    const generations = join(p.vault, 'generations');
    const saved = join(p.vault, 'original');
    try {
      renameSync(generations, saved);
    } catch (error) {
      // A deny-delete directory handle also prevents replacement.
      assert.ok(windows && ['EPERM', 'EACCES', 'EBUSY'].includes(error.code));
      await resume();
      return;
    }
    dir(generations);
    const marker = join(generations, 'sentinel');
    write(marker, 'must survive');
    assert.equal((await resume(false, 1)).error, 'UNSAFE_PATH');
    assert.equal(read(marker), 'must survive');
    assert.equal(f.git(['for-each-ref']), '');
  });

  test('over-budget and high-ratio packs fail before fsck, including unreachable objects', async t => {
    const { f, p, env, server } = await sshFixture(t);
    const first = f.seed(segment([record('verified')]));
    await p.sync(['pull'], env);
    const before = p.seal();
    const second = f.commit([segment([record('later')])], first);
    const pack = join(f.root, 'extra.pack');
    let streams = 0;
    server(socket => {
      // Trusted fixture-side upload-pack hook adds unreachable objects to
      // an otherwise ordinary V2 response, without modifying the remote tree.
      const hook = 'cat >/dev/null; cat ' + shell(pack) + '; exit 0;';
      const sender = spawn('git', ['-c', 'uploadpack.packObjectsHook=' + hook, 'upload-pack', f.remote],
        { ...f.options, env: { ...f.env, GIT_PROTOCOL: 'version=2' } });
      sender.stdin.on('error', () => {});
      sender.stderr.resume();
      socket.pipe(sender.stdin);
      sender.stdout.pipe(socket);
      streams++;
      socket.once('close', () => { if (sender.exitCode === null) sender.kill(); });
    });
    function packWith(oids) {
      write(pack, f.git(['pack-objects', '--stdout', '--revs', '--threads=1', '--window=0'],
        [second, ...oids].join('\n') + '\n', { encoding: null }));
    }
    const blob = bytes => f.git(['hash-object', '-w', '--stdin'], bytes).trim();
    const over = blob(Buffer.alloc(4 * MiB + 1, 90));
    packWith([over]);
    assert.ok(statSync(pack).size < 64 * 1024);
    await p.fails(['pull'], 'VAULT_BUDGET_EXCEEDED', env);
    assert.deepEqual(p.seal(), before);
    const amplified = Array.from({ length: 33 }, (_, i) => blob(Buffer.alloc(4 * MiB, i)));
    packWith(amplified);
    assert.ok(statSync(pack).size < MiB);
    await p.fails(['pull'], 'VAULT_BUDGET_EXCEEDED', env);
    assert.deepEqual(p.seal(), before);
    assert.deepEqual(p.generations(), [p.state().active_generation]);
    assert.equal(streams, 2);
    assert.deepEqual(p.inspect().events.map(e => e.task_id), ['verified']);
  });


  test('a fresh peer restores a multi-commit vault near 48 MiB and refuses an oversized outbound history', async t => {
    const f = fixture(t);
    const p = await f.peer('capacity');
    const wide = (task, i) => {
      const row = record(task, i + 1);
      const { detail, files, next, type, project, ...common } = fullEvent(task, i);
      row.canonical_payload = { ...common, detail, files, next, type, project };
      return row;
    };
    let oid;
    for (let k = 0; k < 12; k++) {
      const file = segment(Array.from({ length: 250 }, (_, i) => wide('large', k * 250 + i)));
      oid = k === 0 ? f.seed(file) : f.commit([file], oid);
    }
    const bytes = f.git(['cat-file', '--batch-all-objects', '--batch-check=%(objectsize)'])
      .trim().split('\n').reduce((total, n) => total + Number(n), 0);
    assert.ok(bytes > 47 * MiB && bytes < 48 * MiB);
    await p.init();
    assert.equal((await p.sync(['pull'])).imported, 3000);
    const before = p.seal();
    await p.start();
    const api = await admin(t, p);
    await upload(api, Array.from({ length: 80 }, (_, i) => wide('additional', i)));
    await p.stop();
    await p.fails(['push'], 'VAULT_BUDGET_EXCEEDED');
    assert.equal(f.head(), oid);
    assert.deepEqual(p.seal(), before);
    assert.deepEqual(p.generations(), [p.state().active_generation]);
  });

  test('segment count and repository-wide object count are enforced independently', async t => {
    const f = fixture(t);
    const p = await f.peer('counts');
    await p.init();
    const original = read(p.file('sync.json'));
    const keys = ['first', 'second'].map(digest);
    f.seed(...Array.from({ length: 65_537 }, (_, i) => {
      const key = keys[i % 2];
      const seq = String(i + 1).padStart(10, '0');
      return ['v1/tasks/' + key.slice(0, 2) + '/' + key + '/' + seq + '-' + seq + '-0123456789abcdef.ndjson', '{}\n'];
    }));
    await p.fails(['pull'], 'VAULT_BUDGET_EXCEEDED');
    assert.deepEqual(p.generations(), []);
    // Small fan-out subtrees keep every object well below the per-object cap.
    f.commit(Array.from({ length: 131_073 }, (_, i) => ['bucket' + (i % 16) + '/' + i, String(i)]));
    f.git(['repack', '--window=0', '-ad']);
    await p.fails(['pull'], 'VAULT_BUDGET_EXCEEDED');
    assert.equal(read(p.file('sync.json')), original);
    assert.deepEqual(p.generations(), []);
    assert.deepEqual(p.inspect().events, []);
  });

  test('an idle upload survives the ordinary request timeout and expires after thirty seconds', async t => {
    const p = await fixture(t).peer('expiry');
    await p.start();
    const a = await admin(t, p), b = await admin(t, p);
    const data = [record('late')];
    const { session } = await a.begin(data);
    await delay(11_000);
    await a.call('import/chunk', { session, expected: [['late', 0]] });
    await b.begin(data, {}, 409);
    await delay(31_000);
    const replacement = await b.begin(data);
    await b.call('import/abort', replacement);
    assert.deepEqual(await p.client.list(), []);
    await p.stop();
  });

  test('dry runs keep fresh devices empty and a repeatable project filter applies both ways', async t => {
    const f = fixture(t);
    const p = await f.peer('filter');
    const first = f.seed(segment([record('wanted')]), segment([record('ignored', 1, date, { project: 'Other' })]));
    const filters = ['--project', project, '--project', 'Documentation'];
    await p.init('--dry-run', ...filters);
    assert.ok(!existsSync(p.vault));
    assert.ok(!existsSync(p.dataDir));
    await p.init(...filters);
    const before = read(p.file('sync.json'));
    const preview = await p.sync(['pull', '--dry-run']);
    assert.equal(preview.pending_import, 1);
    assert.equal(preview.skipped, 1);
    assert.equal(preview.imported, 0);
    assert.equal(f.head(), first);
    assert.equal(read(p.file('sync.json')), before);
    assert.deepEqual(p.generations(), []);
    for (const name of ['sitrepd.sqlite', 'privacy.json', 'admin.token', 'sync.intent']) {
      assert.ok(!existsSync(p.file(name)), name);
    }
    await p.sync(['pull']);
    await p.start();
    assert.deepEqual((await p.client.list()).map(row => row.task_id), ['wanted']);
    await p.add('publish', 0, { project: 'Documentation' });
    await p.add('excluded', 0, { project: 'Other' });
    assert.equal((await p.sync(['push'])).exported, 1);
    const paths = f.paths();
    assert.ok(paths.some(path => path.includes(digest('publish'))));
    assert.ok(!paths.some(path => path.includes(digest('excluded'))));
    await p.stop();
  });

  test('a policy change after commit construction prevents publication and a concurrent append stays pending', async t => {
    const f = fixture(t);
    const p = await f.peer('revision');
    await p.start();
    await p.init();
    await p.add('bound', 0, { detail: 'Progress' });
    const resume = await p.pause(['push'], 'BeforePush:0');
    await p.policy(project, { allow_detail: false });
    const denied = await resume(false, 1);
    assert.ok(['SYNC_SNAPSHOT_CHANGED', 'POLICY_CHANGED'].includes(denied.error));
    assert.equal(f.git(['for-each-ref']), '');
    assert.equal(p.generations().length, 0);
    await p.policy(project, { allow_detail: true });
    const publish = await p.pause(['push'], 'BeforePush:0');
    await p.add('bound', 1);
    assert.equal((await publish(false)).exported, 1);
    assert.equal((await p.sync(['status'])).pending_export, 1);
    assert.equal(p.state().local_watermarks.bound, 1);
    await p.stop();
  });
});
