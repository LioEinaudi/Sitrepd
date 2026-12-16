// Measure a fresh offline Cargo target. No removal of an existing build.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

function measure(command, args) {
  const begin = performance.now();
  execFileSync(command, args, { windowsHide: true, stdio: 'inherit' });
  return Number(((performance.now() - begin) / 1000).toFixed(3));
}
const output = resolve('benchmarks/results/build.json');
const target = mkdtempSync(resolve('rust/target/measurement-'));
try {
  const metadata = {
    rustc: execFileSync('rustc', ['-V'], { encoding: 'utf8' }).trim(),
    node: process.version,
    tsc: execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-v'], { encoding: 'utf8' }).trim(),
    psutil: execFileSync(process.env.PYTHON || 'python', ['-c', 'import psutil;print(psutil.__version__)'],
      { encoding: 'utf8' }).trim(),
    tsc_seconds: measure(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.json']),
    cargo_seconds: measure('cargo', ['build', '--offline', '--locked', '--release',
      '--manifest-path', 'rust/Cargo.toml', '--target-dir', target]),
  };
  const footprint = JSON.parse(execFileSync(process.execPath, [join('benchmarks', 'scripts', 'footprint.mjs')]));
  writeFileSync(output, JSON.stringify({ ...metadata, ...footprint }, null, 2) + '\n');
  console.log(metadata);
} finally {
  rmSync(target, { recursive: true, force: true, maxRetries: 5 });
}
