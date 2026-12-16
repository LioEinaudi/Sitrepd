import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { config } from './config.js';
import { MAX_BYTES } from './protocol.js';
import { version } from './version.js';

function positive(value: string): number {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error('行号必须是正整数。');
  }
  return Number(value);
}

export async function replay(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      from: { type: 'string' }, to: { type: 'string' },
      port: { type: 'string' }, 'data-dir': { type: 'string' },
    },
  });
  const from = positive(values.from ?? '1');
  const to = values.to === undefined ? Infinity : positive(values.to);
  if (positionals.length !== 1 || from > to) {
    throw new Error('用法 sitrepd replay demo/fusion.ndjson [--from 1 --to 15] [--port 4317 --data-dir 目录]');
  }

  const defaults = config();
  const port = Number(values.port ?? defaults.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || values['data-dir'] === '') {
    throw new Error('请指定有效端口和非空数据目录。');
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('./mcp.js', import.meta.url))],
    env: {
      SITREPD_PORT: String(port),
      SITREPD_DATA_DIR: values['data-dir'] ?? defaults.dataDir,
    },
  });
  const client = new Client({ name: 'sitrepd-replay', version });
  async function call(name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args });
    const payload = result.structuredContent as Record<string, unknown> | undefined;
    if (result.isError || !payload) throw new Error(JSON.stringify(payload?.error ?? '未收到工具回执'));
    return payload;
  }

  let line = 0;
  const last = new Map<string, number>();
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const names = tools.map(tool => tool.name);
    if (!names.includes('report_event') || !names.includes('get_task')) {
      throw new Error('找不到必需的 MCP 工具。');
    }
    console.log('模拟回放 · Agent 自报 · MCP', names.join(', '));
    const stream = createReadStream(positionals[0], 'utf8');
    try {
      for await (const raw of createInterface({ input: stream, crlfDelay: Infinity })) {
        line++;
        if (line < from) continue;
        if (Buffer.byteLength(raw) > MAX_BYTES) throw new Error('PAYLOAD_TOO_LARGE 单条简报不能超过 16 KiB。');
        let event;
        try {
          event = JSON.parse(raw.trim());
        } catch {
          throw new Error('该行不是有效 JSON。');
        }
        if (!event || typeof event !== 'object' || Array.isArray(event)) throw new Error('需要事件对象。');
        const ack = await call('report_event', event);
        console.log(JSON.stringify(ack));
        last.set(event.task_id, ack.seq as number);
        if (line === to) break;
      }
    } finally {
      stream.destroy();
    }
    if (!last.size || (to !== Infinity && line < to)) throw new Error('指定行超出文件范围。');
    for (const [task_id, seq] of last) {
      const { version, status } = await call('get_task', { task_id, after_seq: seq });
      if (Number(version) < seq) throw new Error('读回版本落后于已确认序号。');
      console.log('Agent 自报', JSON.stringify({ task_id, version, status }));
    }
  } catch (error) {
    throw new Error(`回放停止（已读 ${line} 行） ${(error as Error).message}`);
  } finally {
    await client.close();
  }
}

if (import.meta.main) replay(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
