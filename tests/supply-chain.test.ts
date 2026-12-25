import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const workflows = '.github/workflows';
const read = (name: string) => readFileSync(join(workflows, name), 'utf8').replaceAll('\r\n', '\n');

test('workflow actions pin commits with version comments and an explicit stable toolchain', () => {
  for (const name of readdirSync(workflows).filter(file => /\.ya?ml$/.test(file))) {
    const yaml = read(name);
    for (const step of yaml.split(/(?=^ +-\s)/m)) {
      for (const line of step.split('\n').filter(line => /\buses['"]?\s*:/.test(line))) {
        assert.match(line, /^ +(?:-\s+)?uses:\s+[\w./-]+@[0-9a-f]{40} +# (?:v\d+\.\d+\.\d+|stable)$/, name + ' ' + line);
        if (line.includes('dtolnay/rust-toolchain@')) {
          assert.match(step, /^ +with:\n(?: +.+\n)*? +toolchain: stable$/m, name);
        }
      }
    }
  }
});

test('Linux CI and release verify the glibc ceiling on pinned native runners', () => {
  const ci = read('ci.yml');
  const release = read('release.yml');
  assert.doesNotMatch(ci + release, /ubuntu-latest/);
  assert.match(ci, /os: \[ubuntu-24\.04, ubuntu-24\.04-arm,/);
  assert.match(release, /os: ubuntu-24\.04\n +target: x86_64-unknown-linux-gnu/);
  assert.match(release, /os: ubuntu-24\.04-arm\n +target: aarch64-unknown-linux-gnu/);
  assert.match(ci, /if: runner\.os == 'Linux'\n +run: node scripts\/verify-linux\.mjs rust\/target\/release\/sitrepd/);
  assert.match(release, /if \(\$IsLinux\) \{\n +node scripts\/verify-linux\.mjs "\$check\/\$name\/\$binary"/);
});

test('CI and release only grant writes to their dedicated release jobs', () => {
  for (const name of ['ci.yml', 'release.yml']) {
    const yaml = read(name);
    assert.match(yaml, /^permissions:\n  contents: read\n\n/m);
    assert.doesNotMatch(yaml, /write-all/);
    const writes = yaml.match(/\b[\w-]+:\s*write\b/g) ?? [];
    assert.deepEqual(writes.sort(), name === 'ci.yml' ? [] : ['attestations: write', 'contents: write', 'id-token: write']);
  }
  assert.match(read('ci.yml'), /cargo metadata --locked --offline/);
  const jobs = read('release.yml').split('\njobs:\n')[1].split(/(?=^  [\w-]+:)/m);
  const job = (name: string) => {
    const body = jobs.find(chunk => chunk.startsWith('  ' + name + ':'));
    assert.ok(body, name);
    assert.match(body, /if: github\.event_name == 'push' && startsWith\(github\.ref, 'refs\/tags\/v'\)/);
    assert.match(body, /uses: actions\/download-artifact@.*\n +with:\n +name: release\n/);
    return body;
  };

  const attest = job('attest');
  const publish = job('publish');
  assert.match(attest, /needs: checksums\n/);
  assert.match(attest, /permissions:\n      contents: read\n      id-token: write\n      attestations: write\n    steps:/);
  assert.match(attest, /subject-path: \|\n +sitrepd-\*\.tar\.gz\n +sitrepd-\*\.zip\n +SHA256SUMS\.txt/);
  assert.match(publish, /needs: \[checksums, attest\]/);
  assert.match(publish, /permissions:\n      contents: write\n    steps:/);
  const check = 'sha256sum --check --strict SHA256SUMS.txt';
  for (const [body, action] of [[attest, 'uses: actions/attest-build-provenance@'], [publish, 'gh release create']]) {
    assert.ok(body.indexOf(check) > body.indexOf('name: release'));
    assert.ok(body.indexOf(action) > body.indexOf(check));
  }
  assert.match(publish, /gh release create .*--draft --verify-tag[\s\S]+sitrepd-\*\.tar\.gz sitrepd-\*\.zip SHA256SUMS\.txt\n +gh release edit .*--draft=false/);
});

test('pinned installers fail closed when gh is missing or rejects a checksum-verified archive', async t => {
  const work = mkdtempSync(join(tmpdir(), 'sitrepd-attestation-'));
  t.after(() => rmSync(work, { recursive: true, force: true, maxRetries: 5 }));
  const windows = process.platform === 'win32';
  const shell = windows ? join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : '/bin/sh';
  const args = windows
    ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', resolve('install.ps1'), '-Version', 'v0.6.1', '-VerifyAttestation', '-NoModifyPath']
    : [resolve('install.sh'), '--version', 'v0.6.1', '--verify-attestation'];
  const dest = join(work, 'bin');
  const log = join(work, 'gh.log');
  const archive = Buffer.from('untrusted archive');
  const digest = createHash('sha256').update(archive).digest('hex');
  let file = '';
  let checksum = '0'.repeat(64);
  const server = createServer((req, res) => {
    if (req.url === '/SHA256SUMS.txt') {
      res.end(checksum + ' *' + file + '\n');
    } else {
      file = req.url!.slice(1);
      res.end(archive);
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  const expectFailure = async (path: string, message: RegExp) => {
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PATH')),
      PATH: path, SITREPD_INSTALL_DIR: dest, SITREPD_VERSION: 'v9.9.9',
      SITREPD_BASE_URL: 'http://127.0.0.1:' + address.port, GH_TEST_LOG: log,
    };
    await assert.rejects(promisify(execFile)(shell, args, { env, timeout: 30_000, windowsHide: true }), message);
    assert.equal(existsSync(dest), false);
  };

  await expectFailure(work, /required command 'gh'|GitHub CLI \(gh\) is required/);
  assert.equal(file, '');
  if (process.platform === 'linux') {
    writeFileSync(join(work, 'getconf'), '#!/bin/sh\necho "glibc 2.39"\n', { mode: 0o700 });
  }
  const path = work + delimiter + process.env.PATH;
  const stub = windows
    ? '@echo off\r\necho %1 %2 "%~3" %4 %5>"%GH_TEST_LOG%"\r\nexit /b 1\r\n'
    : '#!/bin/sh\nprintf \'%s\\n\' "$*" > "$GH_TEST_LOG"\nexit 1\n';
  writeFileSync(join(work, windows ? 'gh.cmd' : 'gh'), stub, { mode: 0o700 });

  await expectFailure(path, /checksum mismatch/i);
  assert.equal(existsSync(log), false);
  checksum = digest;
  await expectFailure(path, /attestation verification failed/i);
  assert.match(file, /^sitrepd-v0\.6\.1-[\w-]+\.(?:tar\.gz|zip)$/);
  const invocation = readFileSync(log, 'utf8').trim().replaceAll('"', '');
  assert.ok(invocation.startsWith('attestation verify '));
  assert.ok(invocation.endsWith(file + ' --repo LioEinaudi/Sitrepd'), invocation);
});
