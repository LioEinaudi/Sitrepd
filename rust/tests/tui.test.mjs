import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { executable, freePort } from '../../dist/tests/backend.js';

test('only the TUI uses terminal libraries and it stays an authenticated client', async () => {
  const src = join(import.meta.dirname, '..', 'src');
  const forbidden = [
    /\brusqlite\b|\bStore\b|sitrepd\.sqlite|\bcrate\s*::\s*(?:store|server)\b/,
    /\buse\s+[^;]*\b(?:store|server|credential|Command)\b/,
    /\bsecurity\s*::\s*auth\s*::\s*credential\b|\bScope\s*::\s*load\b/,
    /\breqwest\b|\bhyper\s*::\s*client\b/,
    /\b(?:std|tokio)\s*::\s*process\b|\bprocess\s*::\s*(?:\{\s*)?Command\b/,
    /\be?print(?:ln)?\s*!|\bstdin\s*\(\s*\)\s*\.\s*read_line\b/,
  ];
  for (const example of [
    'use crate::{client::Client, server::serve};',
    'use crate::{store as db, client};',
    'use crate::security::{auth::credential};',
    'use std::{io, process::{self, Command}};',
  ]) assert.ok(forbidden.some(pattern => pattern.test(example)), example);
  const files = await readdir(src, { recursive: true });
  assert.ok(files.includes(join('tui', 'terminal.rs')));
  for (const path of files.filter(file => file.endsWith('.rs'))) {
    const code = await readFile(join(src, path), 'utf8');
    if (path === 'tui.rs' || path.startsWith('tui' + sep)) {
      for (const pattern of forbidden) assert.doesNotMatch(code, pattern, path);
      if (path !== join('tui', 'terminal.rs')) assert.doesNotMatch(code, /\bstdout\s*\(\s*\)/, path);
    } else {
      assert.doesNotMatch(code, /\b(?:ratatui(?:_crossterm)?|crossterm)\b/, path);
    }
  }
});

test('redirected bare invocation serves and explicit tui refuses without escape codes', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'sitrepd-tui-')));
  const port = String(await freePort());
  const options = { cwd, windowsHide: true, timeout: 15000, env: {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    HOME: cwd, USERPROFILE: cwd, TMPDIR: cwd, TEMP: cwd, TMP: cwd,
    SITREPD_DATA_DIR: join(cwd, 'data'), SITREPD_PORT: port,
  } };
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5 }));
  await assert.rejects(promisify(execFile)(executable, ['tui'], options), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.match(error.stderr, /terminal|tty|终端/i);
    assert.doesNotMatch(error.stderr, /[\x1b\u009b\u009d]/);
    return true;
  });

  const child = spawn(executable, [], options);
  const stopped = once(child, 'close');
  try {
    const lines = createInterface({ input: child.stdout });
    const [line] = await Promise.race([once(lines, 'line'), stopped.then(() => [])]);
    assert.ok(line?.includes('http://127.0.0.1:' + port + '/'));
    assert.doesNotMatch(line, /\x1b/);
  } finally {
    child.kill();
    await stopped;
  }
});

test('real PTY dispatch and terminal restoration', { skip: process.platform === 'win32' }, async () => {
  await promisify(execFile)('python3', [join(import.meta.dirname, 'fixtures', 'tui_pty.py'), executable]);
});
