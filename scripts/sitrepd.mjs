#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const name = process.platform === 'win32' ? 'sitrepd.exe' : 'sitrepd';
const binary = fileURLToPath(new URL('../rust/target/release/' + name, import.meta.url));
const child = spawn(binary, process.argv.slice(2), { stdio: 'inherit', windowsHide: true });
child.on('error', error => {
  console.error(error.code === 'ENOENT'
    ? "Sitrepd binary not found. Run 'npm run build' first."
    : error.message);
  process.exitCode = 1;
});
const interrupt = () => child.kill('SIGINT');
const terminate = () => child.kill('SIGTERM');
process.on('SIGINT', interrupt);
process.on('SIGTERM', terminate);
child.on('exit', (code, signal) => {
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', terminate);
  if (signal) process.kill(process.pid, signal);
  else process.exitCode = code ?? 1;
});
