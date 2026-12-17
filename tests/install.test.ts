import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

test('install script verifies SHA-256 checksums, installs runnable sitrepd, and rejects tampered archives', async t => {
  const work = mkdtempSync(join(tmpdir(), 'sitrepd-installer-'));
  t.after(() => rmSync(work, { recursive: true, force: true, maxRetries: 5 }));

  const version = 'v0.3.1';
  const target = targetTriple();
  const prefix = `sitrepd-${version}-${target}`;
  const isWin = process.platform === 'win32';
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
