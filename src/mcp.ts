import { setTimeout as delay } from 'node:timers/promises';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod/v4';
import { config, readToken } from './config.js';
import { AppError, getTaskSchema, parseEvent, type ReportEvent } from './protocol.js';

const { port, dataDir } = config();
const baseUrl = `http://127.0.0.1:${port}`;
const id = { type: 'string', pattern: '^(?!\\.{1,2}$)[A-Za-z0-9._:-]{1,128}$' };
const text = { type: 'string', minLength: 1, maxLength: 1000 };
const shortName = { type: 'string', minLength: 1, maxLength: 64, pattern: '\\S' };
const sequence = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };

// Flat tool schemas for host compatibility. Apply the service's strict per-type
// schema before forwarding so that unsupported fields are never silently removed.
const tools: Tool[] = [
  {
    name: 'report_event',
    description: '追加一条 Agent 自报。使用短句，省略密钥、个人信息、内部推理与长日志。重试须保持原 ID 和内容，版本冲突先 get_task。ask 后在原会话询问，收到真实答复后再 answer。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['v', 'task_id', 'event_id', 'actor', 'base_version', 'type', 'text'],
      properties: {
        v: { type: 'integer', enum: [1] },
        task_id: id,
        event_id: id,
        actor: shortName,
        subtopic: { ...shortName, description: '当前逻辑子主题的短标题，可用中文。同一阶段连续沿用' },
        session: { ...id, description: '兼容旧版会话标识，未传 subtopic 时用作分组' },
        parent_id: { ...id, description: 'start 禁用。各方案指向本任务已有的问题或派发节点，结果指向各自的方案，不能代替 ref' },
        subagent: { ...shortName, description: 'start 禁用。并行子任务和结果填写执行该分支的子智能体名称' },
        outcome: { type: 'string', enum: ['adopted', 'dropped'], description: '仅 progress、decision、problem、resolve 可用。adopted 代表采纳，dropped 代表舍弃单条路径。resolve 默认采纳' },
        base_version: { ...sequence, description: '创建时为 0，后续使用上次已知版本' },
        type: { type: 'string', enum: ['start', 'progress', 'problem', 'resolve', 'decision', 'ask', 'answer', 'finish'] },
        text,
        detail: { ...text, maxLength: 4000, pattern: '\\S', description: '补充技术说明、关键报错或指标，省略凭据和长日志' },
        files: {
          type: 'array', maxItems: 20, items: { ...text, maxLength: 256, pattern: '\\S' },
          description: '相关文件的相对路径，按纯文本展示，不读取文件',
        },
        next: { ...text, description: '除 finish 禁用外均必填' },
        ref: { ...id, description: '仅 resolve 和 answer 必填，分别指向本任务未解决的 problem 或当前 ask' },
        result: { type: 'string', enum: ['done', 'failed', 'cancelled'], description: '仅 finish 必填' },
        evidence: { ...text, description: 'resolve 和 finish done 必填。其他 finish 可选，其余禁用' },
      },
    },
  },
  {
    name: 'get_task',
    description: '读取 Agent 自报状态、版本、遗留问题、待确认事项与下一步。after_seq 仅返回该序号之后的历史。恢复会话或多方写入前先同步。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['task_id'],
      properties: { task_id: id, after_seq: sequence },
    },
    annotations: { readOnlyHint: true },
  },
];

function reply(payload: Record<string, unknown>, isError = false): CallToolResult {
  return { isError, structuredContent: payload, content: [{ type: 'text', text: JSON.stringify(payload) }] };
}

const receipt = z.object({
  task_id: z.string(), event_id: z.string(), seq: z.number().int().positive(),
  version: z.number().int().positive(), duplicate: z.boolean(),
});
const rejection = z.object({
  error: z.object({ code: z.string(), message: z.string(), version: z.number().int().nonnegative().optional() }),
});
const task = z.object({
  task_id: z.string(), version: z.number().int().positive(), events: z.array(z.unknown()),
  status: z.enum(['running', 'waiting', 'done', 'failed', 'cancelled']),
  next: z.string().nullable(), open_problems: z.array(z.unknown()), pending_ask: z.object({}).passthrough().nullable(),
}).passthrough();

async function forward(path: string, taskId: string, event?: ReportEvent): Promise<CallToolResult> {
  const body = event && JSON.stringify(event);
  for (const wait of [0, 150, 450]) {
    if (wait) await delay(wait);
    try {
      const response = await fetch(baseUrl + path, {
        signal: AbortSignal.timeout(2000),
        redirect: 'error',
        ...(event && {
          method: 'POST',
          headers: { authorization: `Bearer ${readToken(dataDir)}`, 'content-type': 'application/json' },
          body,
        }),
      });
      const data: unknown = await response.json();
      if (response.status >= 400 && response.status < 500) return reply(rejection.parse(data), true);
      if (!response.ok) continue;
      if (event) {
        const ack = receipt.parse(data);
        if (ack.task_id === taskId && ack.event_id === event.event_id &&
            ack.seq === event.base_version + 1 && (ack.duplicate ? ack.version >= ack.seq : ack.version === ack.seq)) {
          return reply(ack);
        }
      } else {
        const state = task.parse(data);
        if (state.task_id === taskId) return reply(state);
      }
    } catch {
      // A dropped response may follow a committed write. Retry the same bytes and ID.
    }
  }
  return reply({ error: event
    ? { code: 'DELIVERY_UNCONFIRMED', message: '未送达或未能确认回执。请检查服务与数据目录，恢复后用原 ID 和内容重试。' }
    : { code: 'READ_FAILED', message: '读取失败，请检查本地汇报服务。' } }, true);
}

const server = new Server({ name: 'sitrepd', version: '0.1.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
// Keep the raw object until the strict application schema can reject every
// extra key. The SDK's default record parser removes '__proto__' silently.
const call = CallToolRequestSchema.extend({
  params: CallToolRequestSchema.shape.params.extend({ arguments: z.unknown().optional() }),
});
server.setRequestHandler(call, async ({ params }) => {
  if (params.name === 'report_event') {
    try {
      const event = parseEvent(params.arguments);
      return forward('/api/events', event.task_id, event);
    } catch (error) {
      if (error instanceof AppError) return reply({ error: { code: error.code, message: error.message } }, true);
      throw error;
    }
  }
  if (params.name === 'get_task') {
    const query = getTaskSchema.safeParse(params.arguments);
    if (!query.success) return reply({ error: { code: 'INVALID_QUERY', message: '请提供合法的 task_id 和可选的非负整数 after_seq。' } }, true);
    const { task_id, after_seq = 0 } = query.data;
    return forward(`/api/tasks/${encodeURIComponent(task_id)}?after_seq=${after_seq}`, task_id);
  }
  return reply({ error: { code: 'UNKNOWN_TOOL', message: '未知工具。' } }, true);
});

await server.connect(new StdioServerTransport());
