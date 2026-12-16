import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

// Capture the daemon's resident modules once, before an in-place upgrade
// can replace them on disk. Use the same ordered inputs in a checkout or tarball.
const manifest = readFileSync(new URL('../../package.json', import.meta.url), 'utf8');
const hash = createHash('sha256');
for (const name of ['main', 'server', 'store', 'protocol', 'daemon', 'config', 'version']) {
  hash.update(readFileSync(new URL(`./${name}.js`, import.meta.url)));
}
export const version: string = JSON.parse(manifest).version;
export const build: string = hash.update(manifest).digest('hex').slice(0, 12);
