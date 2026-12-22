import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, get, type RequestListener } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { TestClient, bearer, executable, getHealth, readToken, startService, stopDaemon,
  freePort, privateTempDir, relayProof, scopes } from './backend.js';

const { version } = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));

// Independently verify the fingerprint in the running binary against build.rs.
// Simulate changed source in memory, without modifying a live checkout or exe.
async function fingerprint(changed = false) {
  const root = fileURLToPath(new URL('../../rust/', import.meta.url));
  const hash = createHash('sha256').update('sitrepd');
  async function add(path: string) {
    const file = join(root, path);
    if ((await stat(file)).isDirectory()) {
      for (const name of (await readdir(file)).sort()) await add(path + '/' + name);
      return;
    }
    let data = await readFile(file);
    if (changed && path === 'src/protocol.rs') data = Buffer.concat([data, Buffer.from('\n// next build\n')]);
    const length = Buffer.alloc(8);
    length.writeBigUInt64LE(BigInt(data.length));
    hash.update(path).update(length).update(data);
  }
  for (const path of ['Cargo.toml', 'Cargo.lock', 'build.rs', 'src', '../dist/web', '../web',
    '../demo', '../skills/agent-report/SKILL.md']) await add(path);
  return hash.digest('hex').slice(0, 12);
}
const build = await fingerprint();

async function fixture(t: TestContext, occupied?: RequestListener) {
  const dir = await realpath(privateTempDir());
  const probe = createServer(occupied).listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  assert.notEqual(port, 4317);
  if (!occupied) await promisify(probe.close.bind(probe))();
  const target = { port, dataDir: dir };
  t.after(async () => {
    if (occupied) await promisify(probe.close.bind(probe))();
    else if (await getHealth(target)) await stopDaemon(target);
    await rm(dir, { recursive: true, force: true });
  });
  const invoke = async (bin: string, command: string, ...args: string[]) => {
    if (!args.includes('--data-dir')) args.push('--data-dir', dir);
    const { stdout, stderr } = await promisify(execFile)(bin, [
      command, '--port', String(port), ...args,
    ], {
      windowsHide: true, timeout: 12_000, cwd: dir,
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, SSH_TTY: '/dev/pts/1',
        HOME: dir, USERPROFILE: dir, TMP: dir, TEMP: dir, TMPDIR: dir,
      },
    });
    assert.equal(stderr, '');
    return stdout;
  };
  const cli = (command: string, ...args: string[]) => invoke(executable, command, ...args);
  return { cli, invoke, dir, target, url: `http://127.0.0.1:${port}/`, file: join(dir, 'daemon.json') };
}

test('后台启动、SSH 转发提示、复用、状态、关闭与重启', async t => {
  const { cli, dir, target, url, file } = await fixture(t);
  assert.match(await cli('status'), /^Sitrepd 离线/);
  const output = await cli('up', '--open', '--stale-seconds', '77');
  const { port } = target;
  const info = await getHealth(target);
  assert.ok(info);
  assert.ok(output.includes(url) && output.includes(String(info.pid)));
  assert.ok(output.includes(`ssh -N -L 127.0.0.1:${port}:127.0.0.1:${port} `));
  assert.doesNotMatch(output, /ExperimentalWarning|Agent 简报/);
  assert.ok((await readFile(join(dir, 'daemon.log'), 'utf8')).includes(url));
  const record = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(record, { pid: info.pid, port, data_dir: dir, started_at: info.started_at });
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
  const index = await (await fetch(url + 'api/tasks', { headers: bearer(dir, 'read') })).json();
  assert.equal(index.instance, info.instance);
  assert.equal(index.stale_seconds, 77);
  assert.ok((await cli('up', '--no-open')).includes(String(info.pid)));
  assert.deepEqual(await getHealth(target), info);
  const status = await cli('status');
  for (const value of ['Sitrepd 在线', String(info.pid), dir, url]) assert.ok(status.includes(value), value);
  assert.match(await cli('down'), /^Sitrepd 已离线/);
  await assert.rejects(stat(file), { code: 'ENOENT' });
  assert.equal(await getHealth(target), null);
  // Simulate the stale metadata left behind after a previous process died.
  await writeFile(file, JSON.stringify({ ...record, pid: 2147483647 }), { mode: 0o600 });
  await cli('up');
  assert.notEqual((await getHealth(target))!.instance, info.instance);
  await cli('down');
});

test('复制可执行文件不改变构建指纹，源文件变更影响下次构建而不改变驻留实例', async t => {
  const { dir, target, cli, invoke } = await fixture(t);
  const copy = join(dir, process.platform === 'win32' ? 'sitrepd.exe' : 'sitrepd');
  await copyFile(executable, copy);
  await invoke(copy, 'up');
  const running = await getHealth(target);
  assert.equal(running?.version, version);
  assert.equal(running?.build, build);
  assert.notEqual(await fingerprint(true), build);
  assert.deepEqual(await getHealth(target), running);
  assert.doesNotMatch(await cli('status'), /sitrepd restart/);
  await cli('restart');
  const current = await getHealth(target);
  assert.notEqual(current?.instance, running?.instance);
  assert.equal(current?.build, build);
});

test('restart 离线时启动，在线时优雅更换实例并保留任务和凭据', async t => {
  const { cli, dir, target, url } = await fixture(t);
  const output = await cli('restart', '--no-open');
  const info = await getHealth(target);
  assert.ok(info);
  assert.equal(info.version, version);
  const raw = await (await fetch(url + 'api/health')).json();
  assert.equal(raw.version, version);
  assert.match(raw.build, /^[a-f0-9]{12}$/);
  assert.equal(raw.build, build);
  assert.equal(info.build, build);
  assert.ok(output.includes(`${version} (${build})`));
  for (const command of ['up', 'status']) {
    const health = await cli(command);
    assert.ok(health.includes(`${version} (${build})`));
    assert.doesNotMatch(health, /sitrepd restart/);
  }
  const tokens = scopes.map(scope => readToken(dir, scope));
  assert.equal(new Set(tokens).size, 3);
  assert.ok(tokens.every(token => /^[0-9a-f]{64}$/.test(token)));
  const client = new TestClient(target);
  await client.report({
    v: 1, task_id: 'upgrade', event_id: 'start', type: 'start', actor: 'test', base_version: 0,
    text: '升级前写入', next: '重启后读取',
  });
  await assert.rejects(cli('restart', '--open', '--no-open'), /互斥/);
  await assert.rejects(cli('restart', '--stale-seconds', '0'), /正整数/);
  assert.deepEqual(await getHealth(target), info);
  assert.match(await cli('restart', '--stale-seconds', '19', '--open'), /ssh -N -L/);
  const current = await getHealth(target);
  assert.ok(current);
  assert.notEqual(current.instance, info.instance);
  assert.equal(current.version, version);
  assert.equal(current.build, build);
  assert.equal((await (await fetch(url + 'api/tasks', { headers: bearer(dir, 'read') })).json()).stale_seconds, 19);
  assert.ok(scopes.every((scope, i) => readToken(dir, scope) === tokens[i]));
  assert.equal((await client.get('upgrade')).goal, '升级前写入');
});

test('restart 接管 v0.2.0 的过期守护记录，保留旧写入凭据和重试语义', async t => {
  const { cli, dir, target, file } = await fixture(t);
  const token = randomBytes(32).toString('hex');
  const tokenFile = join(dir, 'write.token');
  const prior = { pid: 2147483647, port: target.port, data_dir: dir, started_at: '2025-01-01T00:00:00.000Z' };
  await writeFile(tokenFile, token, { flag: 'wx', mode: 0o600 });
  await writeFile(file, JSON.stringify(prior) + '\n', { flag: 'wx', mode: 0o600 });
  await cli('restart', '--no-open');
  const current = await getHealth(target);
  assert.ok(current);
  assert.notEqual(current.started_at, prior.started_at);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {
    pid: current.pid, port: target.port, data_dir: dir, started_at: current.started_at,
  });
  assert.ok(await readFile(tokenFile, 'utf8') === token, '旧写入凭据被替换');
  const client = new TestClient(target);
  const diagnostics = await cli('doctor', '--json');
  assert.ok(!/[a-f0-9]{64}/i.test(diagnostics), 'doctor leaked a credential');
  assert.partialDeepStrictEqual(JSON.parse(diagnostics), {
    security: { legacy_write_token: true, actor_trust: 'self_declared', authorization: 'report.token' },
    service: { state: 'online', privacy_policy: 'standard', read_auth: true },
  });
  assert.match(diagnostics, /write\.token/);
  for (const path of ['api/tasks', 'api/health/full', 'api/events', 'api/shutdown']) {
    const response: Response = await fetch(client.url + path, {
      method: path === 'api/events' || path === 'api/shutdown' ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + token, 'x-sitrepd-instance': current.instance },
    });
    assert.equal(response.status, 401, path);
  }
  const event = {
    v: 1, task_id: 'legacy', event_id: 'first', type: 'start', actor: 'test', base_version: 0,
    text: '旧凭据写入', next: '验证重试',
  };
  const receipt = { task_id: 'legacy', event_id: 'first', seq: 1, version: 1 };
  assert.deepEqual(await client.report(event), { ...receipt, duplicate: false });
  assert.deepEqual(await client.report(event), { ...receipt, duplicate: true });
  assert.equal((await client.get('legacy')).events.length, 1);
  await cli('down');
  await assert.rejects(stat(file), { code: 'ENOENT' });
  assert.ok(await readFile(tokenFile, 'utf8') === token, '关闭后旧凭据丢失');
});

test('up 和 status 对版本或指纹缺失和不匹配提示重启，拒绝停止非托管服务', async t => {
  const instance = randomUUID();
  const started_at = new Date().toISOString();
  let running: { version?: string; build?: string };
  const requests: string[] = [];
  const { cli, file, target } = await fixture(t, (req, res) => {
    if (relayProof(req, res, target.dataDir)) return;
    requests.push(req.method!);
    const health = { ok: true, auth_v: 2, demo: false, read_auth: true, ...running };
    const full = { ...health, pid: process.pid, instance, started_at, port: target.port,
      data_dir: target.dataDir, privacy_policy: 'standard' };
    res.end(JSON.stringify(req.url === '/api/health/full' ? full :
      req.url === '/api/health' ? health : { tasks: [] }));
  });
  await (await startService({ dataDir: target.dataDir })).close();
  const previousBuild = await fingerprint(true);
  for (running of [{}, { version: '0.2.0' }, { version: '0.2.0', build },
    { version }, { version, build: previousBuild }]) {
    const report = JSON.parse(await cli('doctor', '--json'));
    assert.equal(report.service.build_matches, running.build === build);
    assert.equal(report.service.version_matches, running.version === version);
    assert.ok(report.commands.some((c: string) => c.startsWith('sitrepd restart --port ' + target.port + ' --data-dir')));
    for (const command of ['up', 'status']) {
      const output = await cli(command);
      assert.match(output, /^Sitrepd 在线/);
      assert.match(output, /⚠ .*sitrepd restart/);
      assert.ok(output.includes(running.version ?? '未知') && output.includes(version));
      if (running.build) assert.ok(output.includes(`(${running.build})`));
    }
  }
  await assert.rejects(cli('restart'), /拒绝停止/);
  await assert.rejects(stat(file), { code: 'ENOENT' });
  assert.ok(requests.every(method => method === 'GET'));
});

test('旧记录的 PID 已被复用时，取得目录独占锁后才能替换该记录', async t => {
  const { cli, dir, target, file } = await fixture(t);
  const foreground = await startService({ dataDir: dir });
  const stale = JSON.stringify({
    pid: foreground.pid, port: foreground.port, data_dir: dir, started_at: new Date(0).toISOString(),
  });
  await writeFile(file, stale, { mode: 0o600 });
  try {
    await assert.rejects(cli('restart'), /--data-dir/);
    assert.equal(await readFile(file, 'utf8'), stale);
    await assert.rejects(stat(join(dir, 'daemon.log')), { code: 'ENOENT' });
  } finally {
    await foreground.close();
  }
  await cli('restart');
  const info = await getHealth(target);
  assert.ok(info && info.pid !== process.pid);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).pid, info.pid);
  await cli('down');
  await writeFile(file, JSON.stringify({ ...JSON.parse(stale), port: target.port }), { mode: 0o600 });
  await cli('up');
  assert.equal(JSON.parse(await readFile(file, 'utf8')).pid, (await getHealth(target))?.pid);
});

test('an unverified registered listener blocks startup without receiving credentials', async t => {
  const { cli, dir, file, target } = await fixture(t);
  const credentials: (string | undefined)[] = [];
  let delay = false;
  const other = createServer((req, res) => {
    credentials.push(req.headers.authorization);
    if (!delay) res.end(JSON.stringify({ proof: 'invalid' }));
  }).listen(0, '127.0.0.1');
  await once(other, 'listening');
  const address = other.address();
  assert.ok(address && typeof address !== 'string' && address.port !== target.port);
  const record = JSON.stringify({ pid: process.pid, port: address.port, data_dir: dir, started_at: new Date().toISOString() });
  try {
    await writeFile(file, record, { mode: 0o600 });
    await writeFile(join(dir, 'read.token'), randomBytes(32).toString('hex'), { mode: 0o600 });
    for (delay of [false, true]) {
      await assert.rejects(cli('up'), /--data-dir/);
      assert.equal(await readFile(file, 'utf8'), record);
      await assert.rejects(stat(join(dir, 'daemon.log')), { code: 'ENOENT' });
    }
    assert.deepEqual(credentials, [undefined, undefined]);
  } finally {
    await promisify(other.close.bind(other))();
  }
  await cli('up'); // Explicit refusal now permits recovery.
  await cli('down');
});

test('并发启动都复用同一实例，立即停止后不会被迟到的子进程重新拉起', async t => {
  const { cli, target } = await fixture(t);
  const starts = await Promise.all(Array.from({ length: 3 }, async () => {
    const output = await cli('up');
    const health = await getHealth(target);
    assert.ok(health && output.includes('PID ' + health.pid));
    return health;
  }));
  for (const info of starts) assert.deepEqual(info, starts[0]);
  await stopDaemon(target);
  assert.match(await cli('status'), /离线/);
});

for (const count of [2, 5]) for (const different of [false, true]) {
  test(`concurrent up: ${count} callers, ${different ? 'different ports' : 'one port'}, fresh and populated`, async t => {
    // Each race owns and cleans up its own endpoints. Don't allocate a
    // fixture port and probe it again after another test may have reused it.
    const dir = await realpath(privateTempDir());
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }));
    // Repeat the original Linux acceptance sample sizes, including the
    // five-way race on existing databases. Keep a smaller cross-platform run.
    const rounds = process.platform === 'linux' ? (count === 2 ? 30 : 10) : 2;
    for (let round = 0; round < rounds; round++) {
      const dataDir = join(dir, 'data-' + round);
      const file = join(dataDir, 'daemon.json');
      const run = async (port: number, ...args: string[]) => {
        const { stdout } = await promisify(execFile)(executable, [...args, '--port', String(port), '--data-dir', dataDir],
          { cwd: dir, windowsHide: true, timeout: 15_000, env: {
            PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir,
          } });
        return stdout;
      };
      let tokens: string[] | undefined;
      let events: unknown[] = [];
      for (const populated of [false, true]) {
        const ports = new Set<number>();
        while (ports.size < (different ? count : 1)) ports.add(await freePort());
        const requested = different ? [...ports] : Array<number>(count).fill([...ports][0]);
        try {
          const calls = await Promise.allSettled(requested.map(async port => {
            const output = await run(port, 'up', '--no-open');
            const health = await getHealth({ port, dataDir });
            assert.ok(health && output.includes('PID ' + health.pid));
            return health;
          }));
          const winners = calls.filter(result => result.status === 'fulfilled');
          assert.equal(winners.length, different ? 1 : count, JSON.stringify(calls));
          const owner = winners[0].value;
          const { port, pid, started_at } = owner;
          for (const winner of winners) assert.deepEqual(winner.value, owner);
          assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { port, pid, started_at, data_dir: dataDir });
          for (const [i, result] of calls.entries()) {
            if (result.status === 'fulfilled') continue;
            assert.equal(result.reason.code, 1);
            assert.equal(result.reason.stderr.trim(),
              `数据目录已由端口 ${port} 使用，无法以 --port ${requested[i]} 启动。请复用 --port ${port} 或指定其他 --data-dir。`);
            assert.match(await run(requested[i], 'status'), /离线/);
          }
          assert.deepEqual(await getHealth({ port, dataDir }), owner);
          const credentials = scopes.map(scope => readToken(dataDir, scope));
          tokens ??= credentials;
          assert.ok(credentials.every((token, i) => token === tokens![i]));
          if (populated) {
            await run(port, 'restart', '--no-open');
            assert.notEqual((await getHealth({ port, dataDir }))!.instance, owner.instance);
            await run(port, 'progress', 'after', '--task', 'race', '--next', 'verify');
          } else {
            await run(port, 'start', 'before', '--task', 'race', '--next', 'retry', '--no-open', '--no-bind');
          }
          const history = JSON.parse(await run(port, 'resume', 'race', '--full', '--json'));
          assert.equal(history.events.length, events.length + 1);
          assert.deepEqual(history.events.slice(0, -1), events);
          events = history.events;
          await run(port, 'down');
          await assert.rejects(stat(file), { code: 'ENOENT' });
          const db = new DatabaseSync(join(dataDir, 'sitrepd.sqlite'), { readOnly: true });
          try {
            assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
            assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 1);
          } finally {
            db.close();
          }
        } finally {
          if (await stat(file).catch(() => null)) {
            for (const port of ports) await run(port, 'down').catch(() => {});
          }
        }
      }
    }
    t.diagnostic(`${rounds} fresh + ${rounds} populated rounds with one verified instance each`);
  });
}

test('前台和后台不能在不同端口共享数据目录，关闭后释放锁并能冷备份', async t => {
  const { cli, dir, file, target } = await fixture(t);
  const foreground = await startService({ dataDir: dir });
  try {
    await assert.rejects(cli('up'), /--data-dir/);
    await assert.rejects(stat(file), { code: 'ENOENT' });
    assert.equal((await getHealth({ ...target, port: foreground.port }))?.pid, foreground.pid);
  } finally {
    await foreground.close();
  }
  await cli('up');
  await assert.rejects(startService({ dataDir: dir }), /数据目录已被其他服务占用/);
  await new TestClient(target).report({
    v: 1, task_id: 'backup', event_id: 'start', type: 'start', actor: 'test', base_version: 0,
    text: '冷备份', next: '验证恢复',
  });
  await cli('down');
  assert.deepEqual((await readdir(dir)).sort(),
    ['admin.token', 'daemon.log', 'privacy.json', 'read.token', 'report.token', 'sitrepd.sqlite', 'startup.guard']);
  const backup = await mkdtemp(join(dir, 'backup-'));
  await copyFile(join(dir, 'sitrepd.sqlite'), join(backup, 'sitrepd.sqlite'));
  const restored = await startService({ dataDir: backup });
  try {
    const client = new TestClient({ port: restored.port, dataDir: backup });
    assert.equal((await client.get('backup')).goal, '冷备份');
  } finally {
    await restored.close();
  }
  const guard = join(dir, 'startup.guard');
  const before = await stat(guard);
  await cli('purge-history', '--confirm');
  assert.equal((await stat(guard)).ino, before.ino);
  await assert.rejects(stat(join(dir, 'sitrepd.sqlite')), { code: 'ENOENT' });
});

test('健康检查限制 Host 与 Origin，关闭必须验证 PID、实例和凭据', async t => {
  const { cli, dir, target, url, file } = await fixture(t);
  await cli('up');
  const info = await getHealth(target);
  assert.ok(info);
  for (const headers of [{ host: 'example.invalid' }, { origin: 'https://example.invalid' }]) {
    const response = await new Promise<number | undefined>((resolve, reject) => {
      get(url + 'api/health', { headers }, res => {
        res.resume();
        resolve(res.statusCode);
      }).once('error', reject);
    });
    assert.equal(response, 403);
  }
  const shutdown = (headers: Record<string, string>) => fetch(url + 'api/shutdown', { method: 'POST', headers });
  assert.equal((await shutdown({ 'x-sitrepd-instance': info.instance })).status, 401);
  const { authorization } = bearer(dir, 'admin');
  assert.equal((await shutdown({ authorization, 'x-sitrepd-instance': 'stale' })).status, 409);
  assert.equal((await shutdown({ authorization, 'x-sitrepd-instance': info.instance, origin: url.slice(0, -1) })).status, 403);
  const original = await readFile(file, 'utf8');
  try {
    await writeFile(file, JSON.stringify({ ...JSON.parse(original), pid: 2147483647 }));
    await assert.rejects(cli('down'), /PID/);
    await assert.rejects(cli('restart'), /PID/);
  } finally {
    await writeFile(file, original);
  }
  await assert.rejects(cli('up', '--data-dir', join(dir, 'other')), /--port/);
  assert.deepEqual(await getHealth(target), info);
});

test('其他 HTTP 服务占用端口时不创建守护状态或日志，提示更换 --port', async t => {
  const { cli, dir, file, url } = await fixture(t, (_req, res) => res.end('other service'));
  await assert.rejects(cli('up'), /--port/);
  await assert.rejects(stat(file), { code: 'ENOENT' });
  await assert.rejects(stat(join(dir, 'startup.guard')), { code: 'ENOENT' });
  await assert.rejects(stat(join(dir, 'daemon.log')), { code: 'ENOENT' });
  assert.equal(await (await fetch(url)).text(), 'other service');
});

test('up and restart pass the configured floor and open stays non-interactive on SSH', async t => {
  const { cli, target, url } = await fixture(t);
  await cli('up', '--privacy', 'minimal');
  assert.equal((await getHealth(target))?.privacy_policy, 'minimal');
  const output = await cli('open', '--task', 'migration');
  assert.ok(output.includes(url + '?task=migration'));
  assert.match(output, /ssh -N -L/);
  assert.match(output, /sitrepd pair/);
  assert.ok(!/[a-f0-9]{64}/i.test(output));
  await assert.rejects(cli('restart', '--privacy', 'unknown'));
  assert.equal((await getHealth(target))?.privacy_policy, 'minimal');
  await cli('restart', '--privacy', 'strict');
  assert.equal((await getHealth(target))?.privacy_policy, 'strict');
  await cli('restart');
  assert.equal((await getHealth(target))?.privacy_policy, 'strict');
});
