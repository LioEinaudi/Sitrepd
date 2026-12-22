// Run against each native Linux build and the executable extracted from each release archive.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const binary = resolve(process.argv[2]);
const versions = execFileSync('readelf', ['--version-info', '--wide', binary], {
  encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' },
});
// Check version needs, including WEAK entries that can cause loader warnings even on exit 0.
const requirements = [...versions.matchAll(/Name:\s+(GLIBC_\S+)\s+Flags:\s+(\S+)/g)];
assert.ok(requirements.length, 'Missing glibc version requirements');
for (const [, name, flags] of requirements) {
  assert.match(name, /^GLIBC_\d+\.\d+(?:\.\d+)?$/, 'Unknown glibc requirement ' + name);
  const [major, minor, patch = 0] = name.slice('GLIBC_'.length).split('.').map(Number);
  const strength = flags === 'WEAK' ? 'weak' : 'strong';
  console.log(strength, name);
  assert.ok(major < 2 || (major === 2 && (minor < 39 || (minor === 39 && patch === 0))),
    strength + ' requirement exceeds glibc 2.39: ' + name);
}

const probe = createServer().listen(0, '127.0.0.1');
await once(probe, 'listening');
const { port } = probe.address();
await new Promise(resolveClose => probe.close(resolveClose));
assert.ok(port && port !== 4317);
const work = mkdtempSync(join(tmpdir(), 'sitrepd-smoke-'));
const env = {
  PATH: process.env.PATH, HOME: work, TMPDIR: work,
  SITREPD_PORT: String(port), SITREPD_DATA_DIR: join(work, 'data'),
};
const invoke = (...args) => spawnSync(binary, args, { encoding: 'utf8', timeout: 15000, env, cwd: work });
function run(...args) {
  const result = invoke(...args);
  if (result.error) throw result.error;
  assert.equal(result.status, 0, args[0] + ' failed: ' + result.stderr);
  assert.equal(result.stderr, '', args[0] + ' wrote to stderr: ' + result.stderr);
  return result.stdout;
}

try {
  run('--help');
  try {
    run('up', '--no-open');
    assert.equal(JSON.parse(run('status', '--json')).service.state, 'online');
    run('start', 'smoke', '--task', 'smoke', '--next', 'verify', '--no-open', '--no-bind');
    run('progress', 'checked', '--task', 'smoke', '--next', 'resume');
    assert.equal(JSON.parse(run('resume', 'smoke', '--full', '--json')).events.length, 2);
  } catch (error) {
    // Even a failed up can leave a daemon behind. Cleanup must not mask
    // the original failure if shutdown also fails.
    invoke('down');
    throw error;
  }
  run('down');
} finally {
  rmSync(work, { recursive: true, force: true });
}
