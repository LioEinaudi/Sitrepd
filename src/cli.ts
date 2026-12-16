#!/usr/bin/env node
import { parseArgs } from 'node:util';

const usage = `sitrepd [serve] [--port 4317] [--data-dir 目录 | --temp] [--stale-seconds 1800] [--demo]
sitrepd serve --temp --demo --seed [--lang zh|en] [--port 4317] [--stale-seconds 1800]
  --lang 仅选择演示数据语言，默认 zh。界面语言可在画布右上角切换。
sitrepd up [--open | --no-open] [--stale-seconds 1800] [--port 4317] [--data-dir 目录]
sitrepd restart [--open | --no-open] [--stale-seconds 1800] [--port 4317] [--data-dir 目录]
sitrepd down | status [--port 4317] [--data-dir 目录]
sitrepd init [--workspace 目录] [--agents] [--claude] [--dry-run]
  默认向 AGENTS.md 和 CLAUDE.md 写入追踪围栏，--dry-run 仅预览，不开启追踪。
sitrepd untrack [--workspace 目录] [--port 4317] [--data-dir 目录]
  仅移除 .sitrepd/current.json，保留项目指令和历史记录。服务参数仅用于核对绑定。
sitrepd use <task_id> [--actor 名称] [--subtopic 阶段] [--workspace 目录]
sitrepd resume | brief [task_id] [--compact [--recent N] | --full] [--json] [--workspace 目录] [--port 4317] [--data-dir 目录]
  跨 Agent 接力推荐 resume --compact。--recent 取 1–20（默认 5），单独使用时启用精简模式。
  --full 展开所有阶段明细和失败路线。交接只读，绑定任务已结案时提示用 --parent-task 续单。
sitrepd start <目标> --next <下一步> [--task ID] [--no-bind] [--project 项目名] [--parent-task 父任务ID] [--open | --no-open]
  并行任务用 --no-bind 保留工作区绑定。start 忽略 SITREPD_TASK，未传 --task 时生成新 ID。
sitrepd progress | problem | decision | ask <文本> --next <下一步>
sitrepd resolve <文本> --ref <问题 ID> --evidence <依据> --next <下一步>
sitrepd answer <文本> --ref <提问 ID> --next <下一步>
sitrepd finish <文本> [--result done|failed|cancelled] [--evidence <依据>]
  上报选项  --task --actor --subtopic 阶段 --detail --files a,b --event-id --base-version
            --parent 父节点ID --subagent --outcome adopted|dropped（按事件类型）
            --workspace --data-dir --port
  start、progress、answer 可用 --prompt 从标准输入分三行读取身份、真实内容和下一步。
  续报依次使用 --task、SITREPD_TASK、同服务工作区绑定。resume 和 brief 的位置 ID 优先于环境变量。
  --subagent 仅限 progress、problem、decision、resolve，须用 --task 或 SITREPD_TASK 固定任务。
  子代理不得 finish、ask 或 answer（403 SUBAGENT_FORBIDDEN）。
sitrepd mcp [--auto-start] [--port 4317] [--data-dir 目录]
sitrepd install-skill [--claude] [--codex] [--all] [--project 目录]
sitrepd replay 文件.ndjson [--from 1] [--to 15] [--port 4317] [--data-dir 目录]`;

async function main(args: string[]) {
  if (args[0] === '--help' || args[0] === '-h') return console.log(usage);
  const command = args.length && !args[0].startsWith('-') ? args.shift()! : 'serve';

  // Compact handoffs encode only values that cannot safely be quoted across
  // shells. Keep decoded data in the same argv element, even for leading '-'.
  if (['resume', 'brief', 'untrack', 'start', 'progress', 'answer'].includes(command)) {
    for (let i = 0; i < args.length && args[i] !== '--'; i++) {
      const match = /^--(data-dir|workspace|project)-b64=([\w-]+)$/.exec(args[i]);
      if (match) args[i] = `--${match[1]}=${Buffer.from(match[2], 'base64url').toString()}`;
    }
  }

  // Load only the chosen entry point. In particular, stdio never starts SQLite
  // or writes CLI output to the MCP transport.
  switch (command) {
    case 'serve':
      return (await import('./main.js')).serve(args);
    case 'replay':
      return (await import('./replay.js')).replay(args);
    case 'init':
    case 'untrack':
      return (await import('./tracking.js'))[command](args);
    case 'up':
    case 'restart':
    case 'down':
    case 'status':
      return (await import('./commands.js')).manage(command, args);
    case 'use':
    case 'resume':
    case 'brief':
      return (await import('./commands.js')).handoff(command, args);
    case 'start':
    case 'progress':
    case 'problem':
    case 'decision':
    case 'resolve':
    case 'ask':
    case 'answer':
    case 'finish':
      return (await import('./commands.js')).report(command, args);
    case 'install-skill': {
      // Skill sync also works directly from the unbuilt TypeScript checkout.
      const entry = import.meta.url.endsWith('.ts') ? './skill.ts' : './skill.js';
      return (await import(entry)).installSkill(args);
    }
    case 'mcp': {
      const { values } = parseArgs({ args, options: {
        port: { type: 'string' },
        'data-dir': { type: 'string' },
        'auto-start': { type: 'boolean' },
      } });
      if (values['data-dir'] === '') throw new Error('请指定非空数据目录。');
      if (values.port !== undefined) process.env.SITREPD_PORT = values.port;
      if (values['data-dir']) process.env.SITREPD_DATA_DIR = values['data-dir'];
      if (values['auto-start']) process.env.SITREPD_AUTO_START = '1';
      await import('./mcp.js');
      break;
    }
    default:
      throw new Error(usage);
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.name === 'AppError' ? `${error.status} ${error.code} · ${error.message}` : error.message);
  process.exitCode = 1;
});
