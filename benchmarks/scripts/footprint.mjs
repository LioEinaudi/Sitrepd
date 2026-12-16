// Run after npm ci, npm run build and cargo build --release, with Cargo on PATH.
// Measure uncompressed bytes in files, excluding filesystem allocation overhead,
// npm's generated .bin shims, debug symbols in sidecar files and system libraries.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, globSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const bytes = file => statSync(join(root, file)).size;
const read = file => readFileSync(join(root, file), 'utf8');
const glob = patterns => globSync(patterns, { cwd: root });
const sum = numbers => numbers.reduce((a, b) => a + b, 0);
const manifest = JSON.parse(read('package.json'));
const lock = JSON.parse(read('package-lock.json'));

// Physical lines include comments and blank lines. This crate puts unit tests
// in trailing, top-level #[cfg(test)] modules. Count these separately so the
// backend comparison excludes both inline and external test suites.
function lines(text) {
  return text.split('\n').length - Number(text.endsWith('\n'));
}
const rustSource = glob('rust/src/**/*.rs').map(read);
const production = rustSource.map(text => text.split(/^#\[cfg\(test\)\]\r?\nmod tests \{/m, 1)[0]);
const sourceLines = {
  tsBackend: sum(glob('src/**/*.ts').map(file => lines(read(file)))),
  rustBackend: sum(production.map(lines)),
  rustInlineTests: sum(rustSource.map(lines)) - sum(production.map(lines)),
  rustBuildScript: lines(read('rust/build.rs')),
  rustToolSchemasAndUsage: lines(read('rust/src/tools.json')) + lines(read('rust/src/usage.txt')),
};

// Each package-lock install location is counted once. Nested node_modules is
// accounted for by its own lock entries, even when versions are duplicated.
function packageBytes(path) {
  let total = 0;
  for (const item of readdirSync(join(root, path), { withFileTypes: true })) {
    const file = join(path, item.name);
    if (item.isFile()) total += bytes(file);
    if (item.isDirectory() && item.name !== 'node_modules') total += packageBytes(file);
  }
  return total;
}
const npm = {
  directProduction: Object.keys(manifest.dependencies).length,
  lockedAll: Object.keys(lock.packages).length - 1,
  lockedProduction: 0,
  installedProduction: 0,
};
let modules = 0;
for (const [path, entry] of Object.entries(lock.packages)) {
  if (!path || entry.dev) continue;
  npm.lockedProduction++;
  const packageFile = join(path, 'package.json');
  if ((entry.optional || entry.devOptional) && !existsSync(join(root, packageFile))) continue;
  assert.equal(JSON.parse(read(packageFile)).version, entry.version, path + ' differs from package-lock.json');
  npm.installedProduction++;
  modules += packageBytes(path);
}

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

const app = {
  packageManifest: bytes('package.json'), backendJS: 0, web: 0, demo: 0, skill: 0,
};
for (const pattern of manifest.files) {
  const files = glob(pattern);
  assert(files.length, 'Missing built files for ' + pattern);
  const group = pattern.startsWith('dist/src/') ? 'backendJS'
    : pattern.startsWith('demo/') ? 'demo' : pattern.startsWith('skills/') ? 'skill' : 'web';
  app[group] += sum(files.map(bytes));
}
const appBytes = sum(Object.values(app));
const nodeBinary = statSync(process.execPath).size;
const rustBinary = bytes('rust/target/release/sitrepd-rust' + (process.platform === 'win32' ? '.exe' : ''));
console.log(JSON.stringify({
  host, node: process.version, sourceLines, dependencies: { npm, cargo },
  runtimeBytes: {
    ts: { app, appBytes, productionNodeModules: modules, nodeBinary,
      withExistingNode: appBytes + modules, standalone: appBytes + modules + nodeBinary },
    rust: { standalone: rustBinary },
  },
}, null, 2));
