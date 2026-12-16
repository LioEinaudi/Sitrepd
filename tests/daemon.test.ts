import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, copyFile, cp, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, get, type RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { SitrepClient } from '../src/client.js';
import { readToken } from '../src/config.js';
import { ensureDaemon, getHealth, stopDaemon } from '../src/daemon.js';
import { startService } from '../src/server.js';
import { build } from '../src/version.js';

const bin = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const { version } = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));

async function fixture(t: TestContext, occupied?: RequestListener) {
  const dir = await mkdtemp(join(tmpdir(), 'sitrepd daemon-'));
  const probe = createServer(occupied).listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  if (!occupied) await promisify(probe.close.bind(probe))();
  const target = { port, dataDir: dir };
  t.after(async () => {
    if (occupied) await promisify(probe.close.bind(probe))();
    else if (await getHealth(target)) await stopDaemon(target);
    await rm(dir, { recursive: true, force: true });
  });
  const cli = async (command: string, ...args: string[]) => {
    if (!args.includes('--data-dir')) args.push('--data-dir', dir);
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [
      bin, command, '--port', String(port), ...args,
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
  return { cli, dir, target, url: `http://127.0.0.1:${port}/`, file: join(dir, 'daemon.json') };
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
  const index = await (await fetch(url + 'api/tasks')).json();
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
  await writeFile(file, JSON.stringify({ ...record, pid: 2147483647 }));
  await cli('up');
  assert.notEqual((await getHealth(target))!.instance, info.instance);
  await cli('down');
});

test('相同构建在不同目录指纹一致，升级文件后仅新实例读取新指纹', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sitrepd build-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const compiled = join(root, 'dist', 'src');
  await copyFile(new URL('../../package.json', import.meta.url), join(root, 'package.json'));
  await cp(new URL('../src/', import.meta.url), compiled, { recursive: true });
  const moduleUrl = pathToFileURL(join(compiled, 'version.js')).href;
  const running = await import(moduleUrl);
  assert.equal(running.build, build);
  await appendFile(join(compiled, 'protocol.js'), '\n// new build\n');
  const upgraded = await import(moduleUrl + '?upgrade');
  assert.equal(upgraded.version, version);
  assert.notEqual(upgraded.build, build);
  assert.equal(running.build, build);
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
  const token = readToken(dir);
  const client = new SitrepClient(target);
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
  assert.equal((await (await fetch(url + 'api/tasks')).json()).stale_seconds, 19);
  assert.equal(readToken(dir), token);
  assert.equal((await client.get('upgrade')).goal, '升级前写入');
});

test('up 和 status 对版本或指纹缺失和不匹配提示重启，拒绝停止非托管服务', async t => {
  const instance = randomUUID();
  const started_at = new Date().toISOString();
  let running: { version?: string; build?: string };
  const requests: string[] = [];
  const { cli, file, target } = await fixture(t, (req, res) => {
    requests.push(req.method!);
    res.end(JSON.stringify(req.url === '/api/health' ? {
      ok: true, pid: process.pid, instance, started_at, port: target.port,
      data_dir: target.dataDir, ...running,
    } : { tasks: [] }));
  });
  const previousBuild = build === '000000000000' ? '111111111111' : '000000000000';
  for (running of [{}, { version: '0.0.0-legacy' }, { version: '0.0.0-legacy', build },
    { version }, { version, build: previousBuild }]) {
    for (const command of ['up', 'status']) {
      const output = await cli(command);
      assert.match(output, /^Sitrepd 在线/);
      assert.match(output, /sitrepd restart/);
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
  const foreground = await startService({ dataDir: dir, port: 0 });
  const stale = JSON.stringify({
    pid: process.pid, port: foreground.port, data_dir: dir, started_at: new Date(0).toISOString(),
  });
  await writeFile(file, stale);
  try {
    await assert.rejects(cli('restart'), /--data-dir/);
    assert.equal(await readFile(file, 'utf8'), stale);
  } finally {
    await foreground.close();
  }
  await cli('restart');
  const info = await getHealth(target);
  assert.ok(info && info.pid !== process.pid);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).pid, info.pid);
  await cli('down');
  await writeFile(file, JSON.stringify({ ...JSON.parse(stale), port: target.port }));
  await cli('up');
  assert.equal(JSON.parse(await readFile(file, 'utf8')).pid, (await getHealth(target))?.pid);
});

test('并发启动都复用同一实例，立即停止后不会被迟到的子进程重新拉起', async t => {
  const { cli, target } = await fixture(t);
  const starts = await Promise.all(Array.from({ length: 3 }, () => ensureDaemon(target)));
  for (const info of starts) assert.deepEqual(info, starts[0]);
  await stopDaemon(target);
  assert.match(await cli('status'), /离线/);
});

test('前台和后台不能在不同端口共享数据目录，关闭后释放锁并能冷备份', async t => {
  const { cli, dir, file, target } = await fixture(t);
  const foreground = await startService({ dataDir: dir, port: 0 });
  try {
    await assert.rejects(cli('up'), /--data-dir/);
    await assert.rejects(stat(file), { code: 'ENOENT' });
    assert.equal((await getHealth({ ...target, port: foreground.port }))?.pid, process.pid);
  } finally {
    await foreground.close();
  }
  await cli('up');
  await assert.rejects(startService({ dataDir: dir, port: 0 }), { errcode: 5 });
  await new SitrepClient(target).report({
    v: 1, task_id: 'backup', event_id: 'start', type: 'start', actor: 'test', base_version: 0,
    text: '冷备份', next: '验证恢复',
  });
  await cli('down');
  assert.deepEqual((await readdir(dir)).sort(), ['daemon.log', 'sitrepd.sqlite', 'write.token']);
  const backup = await mkdtemp(join(dir, 'backup-'));
  await copyFile(join(dir, 'sitrepd.sqlite'), join(backup, 'sitrepd.sqlite'));
  const restored = await startService({ dataDir: backup, port: 0 });
  try {
    const client = new SitrepClient({ port: restored.port, dataDir: backup });
    assert.equal((await client.get('backup')).goal, '冷备份');
  } finally {
    await restored.close();
  }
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
  const authorization = 'Bearer ' + readToken(dir);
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
  await assert.rejects(stat(join(dir, 'daemon.log')), { code: 'ENOENT' });
  assert.equal(await (await fetch(url)).text(), 'other service');
});
