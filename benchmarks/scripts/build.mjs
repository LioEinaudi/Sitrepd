// Measure a fresh offline Cargo target. No removal of an existing build.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

function measure(command, args) {
  const begin = performance.now();
  execFileSync(command, args, { cwd: root, windowsHide: true, stdio: 'inherit' });
  return Number(((performance.now() - begin) / 1000).toFixed(3));
}
const output = new URL('../results/current/build.json', import.meta.url);
mkdirSync(new URL('.', output), { recursive: true });
mkdirSync(join(root, 'rust/target'), { recursive: true });
const target = mkdtempSync(join(root, 'rust/target/measurement-'));
const tsc = join(root, 'node_modules/typescript/bin/tsc');
try {
  const metadata = {
    rustc: execFileSync('rustc', ['-V'], { encoding: 'utf8' }).trim(),
    node: process.version,
    tsc: execFileSync(process.execPath, [tsc, '-v'], { encoding: 'utf8' }).trim(),
    web_seconds: measure(process.execPath, [tsc, '-p', 'tsconfig.web.json']),
    cargo_seconds: measure('cargo', ['build', '--offline', '--locked', '--release',
      '--manifest-path', 'rust/Cargo.toml', '--target-dir', target]),
  };
  const binary = join(target, 'release', process.platform === 'win32' ? 'sitrepd.exe' : 'sitrepd');
  const footprint = JSON.parse(execFileSync(process.execPath, [join(root, 'benchmarks/scripts/footprint.mjs'), binary]));
  writeFileSync(output, JSON.stringify({ ...metadata, ...footprint }, null, 2) + '\n');
  console.log(metadata);
} finally {
  rmSync(target, { recursive: true, force: true, maxRetries: 5 });
}
