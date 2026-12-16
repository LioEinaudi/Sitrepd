// Run the same black-box assertions with Rust CLI, MCP, HTTP and Web assets.
// TS-only implementation tests remain part of npm test.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const binary = resolve('rust/target/release/sitrepd-rust' + (process.platform === 'win32' ? '.exe' : ''));
const env = { ...process.env, SITREPD_TEST_RUST: binary };
const shared = ['cli','commands','compact','http','init','integration','load','mcp','skill']
  .map(name => 'dist/tests/' + name + '.test.js');
for (const files of [[...shared, 'rust/tests/*.test.mjs'], ['dist/tests/browser.js']]) {
  const result = spawnSync(process.execPath, ['--test', ...files], {env, stdio: 'inherit', windowsHide: true});
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
