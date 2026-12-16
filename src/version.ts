import { readFileSync } from 'node:fs';

// Capture the running build once. An in-place upgrade may replace package.json
// while a previously started daemon is still serving requests.
const manifest = new URL('../../package.json', import.meta.url);
export const version: string = JSON.parse(readFileSync(manifest, 'utf8')).version;
