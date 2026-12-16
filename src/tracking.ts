import { isUtf8 } from 'node:buffer';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { removePointer, replaceFile, trackingRoot } from './workspace.js';

const begin = '<!-- sitrepd:begin -->';
const end = '<!-- sitrepd:end -->';
const block = [
  begin,
  '## sitrepd Continuous Task Tracking',
  '',
  '- Before substantive work, check for `.sitrepd/current.json` in this workspace. If absent, do not enable `sitrepd` unless the user explicitly requests tracking.',
  '- If present, run `sitrepd resume` first. Review dropped paths. For `running` or `waiting`, continue the same task with your own `--actor` (e.g. `codex` or `claude-code`). When waiting, record only a real reply with `answer --ref` before resuming work.',
  '- After `done`, `failed` or `cancelled`, automatically start linked work with `sitrepd start "<goal>" --parent-task <previous_task_id> --actor "<your-agent>" --next "<first_step>"` on the same service, preserving the bound `project`. Continue tracking until `sitrepd untrack`.',
  '- Report milestones, tests/benchmarks, blockers, falsified options (`--outcome dropped`), sub-agent dispatch and collection, and handoffs. Use `progress` with `--detail` and verification results for intermediate turns and commits. Only `finish` on explicit user closure, acceptance, or transition to a new independent phase.',
  end,
].join('\n');

function updateRules(source: string, file: string) {
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const rules = block.replaceAll('\n', newline);
  const start = source.indexOf(begin);
  const stop = source.indexOf(end);
  if (start < 0 && stop < 0) {
    const separator = !source || source === '\uFEFF' ? '' : source.endsWith('\n') ? newline : newline.repeat(2);
    return source + separator + rules + newline;
  }
  // Never guess which user text belongs to an incomplete or duplicate block.
  if (start < 0 || stop < start || start !== source.lastIndexOf(begin) || stop !== source.lastIndexOf(end) ||
      !/^[ \t]*<!-- sitrepd:begin -->[ \t]*\r?$/m.test(source.replace(/^\uFEFF/, '')) ||
      !/^[ \t]*<!-- sitrepd:end -->[ \t]*\r?$/m.test(source)) {
    throw new Error('sitrepd 围栏缺失、重复或格式不正确，请先检查 ' + file);
  }
  return source.slice(0, start) + rules + source.slice(stop + end.length);
}

function plan(file: string) {
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error('项目指令必须是普通文件，不能是链接 ' + file);
  const raw = info ? readFileSync(file) : Buffer.alloc(0);
  if (!isUtf8(raw) || raw.includes(0)) throw new Error('项目指令必须是 UTF-8 文本 ' + file);
  const source = raw.toString();
  const content = updateRules(source, file);
  const status = !info ? 'created' : content === source ? 'up-to-date' : 'updated';
  return { file, mode: info?.mode, content, status };
}

export function init(args: string[]) {
  const flag = { type: 'boolean' } as const;
  const { values } = parseArgs({ args, options: {
    workspace: { type: 'string' }, agents: flag, claude: flag, 'dry-run': flag,
  } });
  const root = trackingRoot(values.workspace ?? process.cwd());
  const targets = [];
  // Preflight both destinations before changing either file.
  if (values.agents || !values.claude) targets.push(plan(join(root, 'AGENTS.md')));
  if (values.claude || !values.agents) targets.push(plan(join(root, 'CLAUDE.md')));
  const preview = values['dry-run'];
  for (const { file, mode, content, status } of targets) {
    if (!preview && status !== 'up-to-date') {
      if (mode === undefined) writeFileSync(file, content, { flag: 'wx' });
      else replaceFile(file, content, mode & 0o777);
    }
    console.log((preview ? '[dry-run] ' : '') + status + ' ' + file);
  }
  if (preview) console.log('\n' + block + '\n');
  console.log('AGENTS.md 和 CLAUDE.md 是项目文件，可自行决定是否提交到 Git。');
}

export function untrack(args: string[]) {
  const string = { type: 'string' } as const;
  const { values } = parseArgs({ args, options: { workspace: string, port: string, 'data-dir': string } });
  const port = values.port === undefined ? undefined : Number(values.port);
  const dataDir = values['data-dir'];
  if ((port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) || dataDir === '') {
    throw new Error('请指定有效的 --port 和 --data-dir。');
  }
  console.log(removePointer(values.workspace ?? process.cwd(), { port, dataDir })
    ? '工作区持续追踪已关闭。历史记录仍完整保留在本地画布中，后续普通对话不再自动上报。'
    : '当前工作区未开启持续追踪。');
}
