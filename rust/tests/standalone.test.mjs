import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, readFile, realpath, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { promisify } from 'node:util';

test('copied binary with empty tool PATH embeds every Web asset, seed and Skill', { timeout: 30000 }, async t => {
  const source = resolve(process.env.SITREPD_BIN || 'rust/target/release/sitrepd' +
    (process.platform === 'win32' ? '.exe' : ''));
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'sitrepd-portable-')));
  const bin = join(dir, basename(source));
  await copyFile(source, bin);
  const options = { cwd: dir, windowsHide: true, env: {
    PATH: dir, SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir, TEMP: dir, TMP: dir, TMPDIR: dir,
  } };
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  assert.notEqual(port, 4317);
  await promisify(probe.close.bind(probe))();
  const child = spawn(bin, ['serve', '--temp', '--demo', '--seed', '--lang', 'en', '--port', String(port)], options);
  const stopped = once(child, 'close');
  t.after(async () => {
    child.kill();
    await stopped;
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const reader = createInterface({input: child.stdout});
  let ready = false;
  for await (const line of reader) {
    if (line.startsWith('Replayed all 24')) {
      ready = true;
      break;
    }
  }
  assert.ok(ready);
  const root = 'http://127.0.0.1:' + port + '/';
  const index = await (await fetch(root + 'api/tasks')).json();
  assert.equal(index.tasks.length, 4);
  assert.equal(index.tasks.reduce((n, task) => n + task.version, 0), 24);
  const assets = ['index.html', 'project.css', 'style.css', 'manifest.webmanifest', 'icon.svg'];
  const modules = (await readdir('web')).filter(f => f.endsWith('.ts')).map(f => f.slice(0, -3) + '.js');
  for (const name of [...assets, ...modules]) {
    const response = await fetch(root + (name === 'index.html' ? '' : name));
    assert.equal(response.status, 200);
    const bytes = await readFile(join(name.endsWith('.js') ? 'dist/web' : 'web', name));
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  }
  const skill = await readFile('skills/agent-report/SKILL.md');
  const { stdout } = await promisify(execFile)(bin, ['install-skill', '--project', dir], options);
  const projectFiles = ['.claude', '.agents'].map(host => join(dir, host, 'skills/agent-report/SKILL.md'));
  assert.deepEqual(stdout.trim().split(/\r?\n/), projectFiles.map(file => 'installed ' + file));
  for (const file of projectFiles) assert.deepEqual(await readFile(file), skill);
  await promisify(execFile)(bin, ['install-skill', '--agy'], options);
  assert.deepEqual(await readFile(join(dir, '.gemini/config/skills/agent-report/SKILL.md')), skill);
});
