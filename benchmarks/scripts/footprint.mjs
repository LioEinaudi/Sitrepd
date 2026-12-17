// Run after npm ci and npm run build:rust, with Cargo on PATH.
// Distribution size excludes filesystem allocation overhead, sidecar debug
// symbols and system libraries. Embedded assets are included in the binary.
import { execFileSync } from 'node:child_process';
import { globSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = file => readFileSync(join(root, file), 'utf8');
const glob = patterns => globSync(patterns, { cwd: root });
const sum = numbers => numbers.reduce((a, b) => a + b, 0);
const manifest = JSON.parse(read('package.json'));
const lock = JSON.parse(read('package-lock.json'));

// Physical lines include comments and blank lines. This crate puts unit tests
// in trailing, top-level #[cfg(test)] modules. Count these separately so the
// production line count excludes both inline and external test suites.
function lines(text) {
  return text.split('\n').length - Number(text.endsWith('\n'));
}
const rustSource = glob('rust/src/**/*.rs').map(read);
const production = rustSource.map(text => text.split(/^#\[cfg\(test\)\]\r?\nmod tests \{/m, 1)[0]);
const sourceLines = {
  webTypeScript: sum(glob('web/**/*.ts').map(file => lines(read(file)))),
  rustBackend: sum(production.map(lines)),
  rustInlineTests: sum(rustSource.map(lines)) - sum(production.map(lines)),
  rustBuildScript: lines(read('rust/build.rs')),
  rustToolSchemasAndUsage: lines(read('rust/src/tools.json')) + lines(read('rust/src/usage.txt')),
};

const npm = {
  directDevelopment: Object.keys(manifest.devDependencies).length,
  directProduction: Object.keys(manifest.dependencies ?? {}).length,
  lockedAll: Object.keys(lock.packages).length - 1,
};

// Cargo's normal dependency graph for the native target includes proc macros,
// excludes build-only and dev edges, and is already linked into the executable.
// Count distinct package IDs. The lockfile also includes other targets.
const exec = (cmd, args) => execFileSync(cmd, args, {
  cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024,
});
const host = exec('rustc', ['-vV']).match(/^host: (\S+)/m)[1];
const { resolve } = JSON.parse(exec('cargo', ['metadata', '--offline', '--locked',
  '--manifest-path', 'rust/Cargo.toml', '--format-version', '1', '--filter-platform', host]));
const graph = new Map(resolve.nodes.map(node => [node.id, node.deps
  .filter(dep => dep.dep_kinds.some(edge => edge.kind === null)).map(dep => dep.pkg)]));
const native = new Set(graph.get(resolve.root));
const directProduction = native.size;
for (const id of native) for (const dep of graph.get(id)) native.add(dep);
const cargo = {
  directProduction, nativeProduction: native.size,
  lockedAll: read('rust/Cargo.lock').match(/^\[\[package\]\]\r?$/gm).length - 1,
};

const binary = process.argv[2] ?? join(root, 'rust/target/release/sitrepd' + (process.platform === 'win32' ? '.exe' : ''));
console.log(JSON.stringify({
  host, node: process.version, sourceLines, dependencies: { npm, cargo },
  runtimeBytes: { standalone: statSync(binary).size },
}, null, 2));
