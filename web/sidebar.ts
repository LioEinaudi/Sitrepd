import type { Summary } from './ui.js';

export type TreeKey = `project:${string}` | `task:${string}`;
export type SidebarView = 'featured' | 'all';
export type SidebarTree = {
  key: TreeKey;
  project: string | null;
  rows: Summary[];
  fingerprint: string;
  pinned: boolean;
  autoSelected: boolean;
};

export function isParentProject(row: Summary): row is Summary & { project: string } {
  return typeof row.project === 'string' && row.project.length > 0;
}

export function treeKey(row: Summary): TreeKey {
  return isParentProject(row) ? `project:${row.project}` : `task:${row.task_id}`;
}

// SHA-256 round constants from FIPS 180-4, section 4.2.2.
const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function rotr(x: number, n: number) {
  return (x >>> n) | (x << (32 - n));
}

// Keep projection synchronous so a delayed digest cannot redraw a locked sidebar.
export function sha256Base64Url(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const padded = new Uint8Array(Math.ceil((bytes.length + 9) / 64) * 64);
  const data = new DataView(padded.buffer);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  data.setBigUint64(padded.length - 8, BigInt(bytes.length) * 8n);

  const hash = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = data.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15], y = w[i - 2];
      const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3);
      const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10);
      w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    let [a, b, c, d, e, f, g, h] = hash;
    for (let i = 0; i < 64; i++) {
      const choose = (e & f) ^ (~e & g);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const t1 = h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + choose + K[i] + w[i];
      const t2 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + majority;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    [a, b, c, d, e, f, g, h].forEach((word, i) => { hash[i] += word; });
  }
  const digest = new DataView(new ArrayBuffer(32));
  hash.forEach((word, i) => digest.setUint32(i * 4, word));
  return btoa(String.fromCharCode(...new Uint8Array(digest.buffer)))
    .replaceAll('+', '-').replaceAll('/', '_').replace('=', '');
}

export function projectTreeFingerprint(project: string): string {
  return 'p:' + sha256Base64Url(JSON.stringify(['sitrepd:featured:v1', 'project', project]));
}

export function treeFingerprint(row: Summary): string {
  return isParentProject(row) ? projectTreeFingerprint(row.project) : '';
}

const priority = { waiting: 0, running: 1, done: 2, failed: 2, cancelled: 2 };
function compare(a: Summary, b: Summary) {
  return priority[a.status] - priority[b.status]
    || Date.parse(b.updated_at) - Date.parse(a.updated_at)
    || Date.parse(b.started_at) - Date.parse(a.started_at)
    || (a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : 0);
}

export function projectSidebar(
  tasks: readonly Summary[], { maxTrees, pins }: { maxTrees: number; pins: readonly string[] | null },
  view: SidebarView, query: string, selected?: string, project?: string,
) {
  const groups = new Map<TreeKey, SidebarTree>();
  let active: TreeKey | undefined = typeof project === 'string' && project.length > 0 ? `project:${project}` : undefined;
  for (const row of tasks) {
    const key = treeKey(row);
    if (row.task_id === selected) active = key;
    const tree = groups.get(key);
    if (tree) tree.rows.push(row);
    else {
      const name = isParentProject(row) ? row.project : null;
      let fingerprint: string | undefined;
      groups.set(key, {
        key, project: name, rows: [row], pinned: false, autoSelected: false,
        get fingerprint() { return name === null ? '' : fingerprint ??= projectTreeFingerprint(name); },
      });
    }
  }

  const all = [...groups.values()];
  const projects = all.filter(tree => tree.project !== null);
  const ranked = projects.map(tree => ({
    tree, best: tree.rows.reduce((a, b) => compare(a, b) <= 0 ? a : b),
  }));
  ranked.sort((a, b) => compare(a.best, b.best));
  const featured: SidebarTree[] = [];
  for (const { tree } of ranked.slice(0, maxTrees)) {
    tree.autoSelected = true;
    if (pins === null) featured.push(tree);
  }
  if (pins !== null) {
    const available = new Map(projects.map(tree => [tree.fingerprint, tree]));
    for (const pin of pins) {
      const tree = available.get(pin);
      if (!tree || tree.pinned) continue;
      tree.pinned = true;
      featured.push(tree);
    }
  }

  const term = query.trim().toLowerCase();
  let trees = view === 'all' ? all : featured;
  if (term) {
    const matches = (row: Summary) => [isParentProject(row) ? row.project : '', row.task_id, row.actor, row.goal]
      .some(field => field.toLowerCase().includes(term));
    trees = [];
    for (const tree of all) {
      const rows = tree.rows.filter(matches);
      if (rows.length) trees.push({ ...tree, rows });
    }
  }
  return {
    trees, projects, featuredCount: featured.length, totalCount: all.length,
    searchingAll: view === 'featured' && !!term,
    activeOutside: view === 'featured' && !term && active !== undefined && groups.has(active)
      && !featured.some(tree => tree.key === active),
  };
}
