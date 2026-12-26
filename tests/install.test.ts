import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { executable } from './backend.js';

const runAsync = promisify(execFile);

function targetTriple() {
  if (process.platform === 'win32') return 'x86_64-pc-windows-msvc';
  if (process.platform === 'darwin') {
    return process.arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
  }
  if (process.platform === 'linux') {
    return process.arch === 'arm64' ? 'aarch64-unknown-linux-gnu' : 'x86_64-unknown-linux-gnu';
  }
  throw new Error('Unsupported test platform: ' + process.platform + '/' + process.arch);
}

test('Linux installer checks the complete GNU libc version before download or replacement', async t => {
  const shell = process.platform === 'win32' ? 'sh' : '/bin/sh';
  if (process.platform === 'win32' && spawnSync(shell, ['-c', 'test -x /bin/sh'], { windowsHide: true }).status !== 0) {
    return t.skip('Git Bash /bin/sh is unavailable');
  }
  const work = mkdtempSync(join(tmpdir(), 'sitrepd-glibc-'));
  t.after(() => rmSync(work, { recursive: true, force: true, maxRetries: 5 }));
  copyFileSync(resolve('install.sh'), join(work, 'install.sh'));
  for (const dir of ['tools', 'missing', 'installed']) mkdirSync(join(work, dir));
  const installed = join(work, 'installed', 'sitrepd');
  writeFileSync(installed, 'previous');
  const stub = (file: string, body: string) => writeFileSync(join(work, file), '#!/bin/sh\n' + body + '\n', { mode: 0o700 });
  stub('tools/uname', 'case "$1" in -s) echo Linux;; -m) echo x86_64;; esac');
  // The empty getconf case must still pass the earlier tool availability checks.
  for (const tool of ['curl', 'tar', 'awk', 'sha256sum']) stub('missing/' + tool, 'exit 99');

  const prefix = 'sitrepd-v0.7.0-x86_64-unknown-linux-gnu';
  mkdirSync(join(work, prefix));
  stub(prefix + '/sitrepd', '[ "$1" = --help ] || exit 1\nif [ -n "$WARNING" ]; then echo "$WARNING" >&2; fi');
  const archive = execFileSync('tar', ['-czf', '-', '-C', work, prefix], { windowsHide: true });
  const digest = createHash('sha256').update(archive).digest('hex');
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url!);
    res.end(req.url === '/SHA256SUMS.txt' ? digest + ' *' + prefix + '.tar.gz\n' : archive);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const run = (libc?: string, warning = '') => {
    requests.length = 0;
    const path = libc === undefined ? './tools:./missing' : './tools:/usr/bin:/bin:$PATH';
    return runAsync(shell, ['-c', 'PATH="' + path + '" exec /bin/sh ./install.sh'], {
      cwd: work, windowsHide: true, timeout: 15000,
      env: { ...process.env, SITREPD_VERSION: 'v0.7.0', SITREPD_INSTALL_DIR: './installed',
        SITREPD_BASE_URL: 'http://127.0.0.1:' + address.port, TMPDIR: '.', TEST_LIBC: libc, WARNING: warning },
    });
  };
  for (const libc of [undefined, 'glibc 2.9', 'glibc 2.31', 'glibc 2.34', 'glibc 2.36', 'glibc 2.38',
    'musl 1.2', '', 'glibc 2', 'glibc 2.39.0', 'glibc 2.39x', 'glibc 2.39\nother']) {
    if (libc !== undefined) {
      stub('tools/getconf', '[ "$LC_ALL" = C ] && [ "$*" = GNU_LIBC_VERSION ] || exit 1\nprintf "%s\\n" "$TEST_LIBC"');
    }
    await assert.rejects(run(libc), (err: { code: number; stderr: string }) => {
      assert.equal(err.code, 1);
      assert.ok(err.stderr.includes(libc || 'unknown libc'), err.stderr);
      assert.match(err.stderr, /glibc >= 2\.39/);
      assert.ok(err.stderr.includes('npm ci && npm run build:web && cargo build --release --locked --manifest-path rust/Cargo.toml'));
      return true;
    });
    assert.deepEqual(requests, []);
    assert.deepEqual(readdirSync(join(work, 'installed')), ['sitrepd']);
    assert.equal(readFileSync(installed, 'utf8'), 'previous');
  }
  await assert.rejects(run('glibc 2.39', 'loader warning'), /loader warning/);
  assert.equal(readFileSync(installed, 'utf8'), 'previous');
  for (const libc of ['glibc 2.39', 'glibc 2.41', 'glibc 2.100', 'glibc 3.0']) {
    await run(libc);
    assert.deepEqual(requests, ['/' + prefix + '.tar.gz', '/SHA256SUMS.txt']);
    assert.deepEqual(readFileSync(installed), readFileSync(join(work, prefix, 'sitrepd')));
  }
});

test('install script verifies SHA-256 checksums, installs runnable sitrepd, and rejects tampered archives', async t => {
  const work = mkdtempSync(join(tmpdir(), 'sitrepd-installer-'));
  t.after(() => rmSync(work, { recursive: true, force: true, maxRetries: 5 }));

  const version = 'v0.7.0';
  const target = targetTriple();
  const prefix = `sitrepd-${version}-${target}`;
  const isWin = process.platform === 'win32';
  if (process.platform === 'linux') {
    writeFileSync(join(work, 'getconf'), '#!/bin/sh\necho "glibc 2.39"\n', { mode: 0o700 });
  }
  const binName = isWin ? 'sitrepd.exe' : 'sitrepd';
  const archiveName = isWin ? `${prefix}.zip` : `${prefix}.tar.gz`;

  const stage = join(work, 'stage', prefix);
  const serveDir = join(work, 'serve');
  mkdirSync(stage, { recursive: true });
  mkdirSync(serveDir, { recursive: true });
  copyFileSync(executable, join(stage, binName));
  copyFileSync(resolve('README.md'), join(stage, 'README.md'));
  copyFileSync(resolve('LICENSE'), join(stage, 'LICENSE'));

  const archivePath = join(serveDir, archiveName);
  if (isWin) {
    execFileSync('powershell', [
      '-NoProfile', '-Command',
      `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory('${join(work, 'stage')}', '${archivePath}')`,
    ], { windowsHide: true });
  } else {
    execFileSync('tar', ['-czf', archivePath, '-C', join(work, 'stage'), prefix]);
  }

  const digest = createHash('sha256').update(readFileSync(archivePath)).digest('hex');
  let checksums = `${digest} *${archiveName}\n`;

  const server = createServer((req, res) => {
    if (req.url === '/' + archiveName) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(readFileSync(archivePath));
    } else if (req.url === '/SHA256SUMS.txt') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(checksums);
    } else {
      res.writeHead(404);
      res.end('not found');
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolveClose => server.close(() => resolveClose())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const runInstaller = async (dest: string) => {
    const env = {
      ...process.env,
      ...(process.platform === 'linux' && { PATH: work + ':' + process.env.PATH }),
      SITREPD_VERSION: version,
      SITREPD_INSTALL_DIR: dest,
      SITREPD_BASE_URL: baseUrl,
      SITREPD_NO_MODIFY_PATH: '1',
    };
    const [cmd, args] = isWin
      ? ['powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', resolve('install.ps1')]]
      : ['sh', [resolve('install.sh')]];
    try {
      const { stdout, stderr } = await runAsync(cmd, args, { env, encoding: 'utf8', windowsHide: true, timeout: 30_000 });
      return { ok: true, stdout, stderr };
    } catch (error) {
      const err = error as { stdout?: string; stderr?: string; message?: string };
      return { ok: false, stdout: err.stdout ?? '', stderr: err.stderr ?? err.message ?? '' };
    }
  };

  // 1. Valid checksum installs cleanly and binary passes self-check.
  const goodDir = join(work, 'good-bin');
  const ok = await runInstaller(goodDir);
  assert.equal(ok.ok, true, ok.stdout + ok.stderr);
  const installed = join(goodDir, binName);
  assert.equal(existsSync(installed), true);
  const help = spawnSync(installed, ['--help'], { encoding: 'utf8', windowsHide: true });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /sitrepd \[serve\]/);

  // 2. Tampered checksum MUST fail without installing the binary.
  const badDir = join(work, 'bad-bin');
  const wrong = (digest[0] === '0' ? '1' : '0') + digest.slice(1);
  checksums = `${wrong} *${archiveName}\n`;
  const fail = await runInstaller(badDir);
  assert.equal(fail.ok, false);
  assert.equal(existsSync(join(badDir, binName)), false);
});
