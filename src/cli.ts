#!/usr/bin/env node
import { parseArgs } from 'node:util';

const usage = `sitrepd [serve] [--port 4317] [--data-dir 目录 | --temp] [--stale-seconds 1800] [--demo]
sitrepd serve --temp --demo --seed [--port 4317] [--stale-seconds 1800]
sitrepd up [--open | --no-open] [--stale-seconds 1800] [--port 4317] [--data-dir 目录]
sitrepd down | status [--port 4317] [--data-dir 目录]
sitrepd use <task_id> [--actor 名称] [--subtopic 主题] [--workspace 目录]
sitrepd resume | brief [task_id] [--json] [--workspace 目录] [--port 4317] [--data-dir 目录]
sitrepd mcp [--auto-start] [--port 4317] [--data-dir 目录]
sitrepd replay 文件.ndjson [--from 1] [--to 15] [--port 4317] [--data-dir 目录]`;

async function main(args: string[]) {
  if (args[0] === '--help' || args[0] === '-h') return console.log(usage);
  const command = args.length && !args[0].startsWith('-') ? args.shift() : 'serve';

  // Load only the chosen entry point. In particular, stdio never starts SQLite
  // or writes CLI output to the MCP transport.
  switch (command) {
    case 'serve':
      return (await import('./main.js')).serve(args);
    case 'replay':
      return (await import('./replay.js')).replay(args);
    case 'up':
    case 'down':
    case 'status':
      return (await import('./commands.js')).manage(command, args);
    case 'use':
    case 'resume':
    case 'brief':
      return (await import('./commands.js')).handoff(command, args);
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
  console.error(error.message);
  process.exitCode = 1;
});
