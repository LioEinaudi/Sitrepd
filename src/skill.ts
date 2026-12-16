import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

function syncSkill(root: string, host: string, source: Buffer) {
  // A project may link its skill directory to a shared or global location.
  // Refuse redirected destinations before creating anything beneath them.
  let dir = root;
  for (const name of [host, 'skills', 'agent-report']) {
    dir = join(dir, name);
    const entry = lstatSync(dir, { throwIfNoEntry: false });
    if (!entry) mkdirSync(dir, { recursive: true });
    else if (!entry.isDirectory()) throw new Error('Skill 目录必须是普通目录 ' + dir);
  }
  const file = join(dir, 'SKILL.md');
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isFile() || existing.nlink > 1) throw new Error('Skill 目标必须是普通文件 ' + file);
    if (readFileSync(file).equals(source)) return console.log('up-to-date ' + file);
  }
  const temp = join(dir, randomUUID() + '.tmp');
  try {
    writeFileSync(temp, source, { flag: 'wx' });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
  console.log((existing ? 'updated ' : 'installed ') + file);
}

export function installSkill(args: string[]) {
  const flag = { type: 'boolean' } as const;
  const { values } = parseArgs({ args, options: {
    claude: flag, codex: flag, all: flag, project: { type: 'string' },
  } });
  if (values.project !== undefined && !values.project.trim()) throw new Error('--project 目录不能为空。');
  const root = resolve(values.project ?? (process.env.HOME || process.env.USERPROFILE || homedir()));
  const bundle = new URL(import.meta.url.endsWith('.ts') ? '../' : '../../', import.meta.url);
  const source = readFileSync(new URL('skills/agent-report/SKILL.md', bundle));
  const all = values.all || (!values.claude && !values.codex);
  if (all || values.claude) syncSkill(root, '.claude', source);
  if (all || values.codex) syncSkill(root, '.agents', source);
}
