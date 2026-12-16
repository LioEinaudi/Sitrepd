import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod/v4';
import { SitrepClient } from './client.js';
import { config } from './config.js';
import { AppError, getTaskSchema, parseEvent } from './protocol.js';
import { version } from './version.js';

const client = new SitrepClient(config(), process.env.SITREPD_AUTO_START === '1');
const id = { type: 'string', pattern: '^(?!\\.{1,2}$)[A-Za-z0-9._:-]{1,128}$' };
const text = { type: 'string', minLength: 1, maxLength: 1000 };
const shortName = { type: 'string', minLength: 1, maxLength: 64, pattern: '\\S' };
const sequence = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };

// Flat tool schemas for host compatibility. Apply the service's strict per-type
// schema before forwarding so that unsupported fields are never silently removed.
const tools: Tool[] = [
  {
    name: 'report_event',
    description: '追加一条 Agent 自报。使用短句，省略密钥、个人信息、内部推理与长日志。重试须保持原 ID 和内容，版本冲突先 get_task。仅主 Agent 可 finish、ask 或 answer，携带 subagent 会返回 403 SUBAGENT_FORBIDDEN。ask 后在原会话询问，收到真实答复后再 answer。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['v', 'task_id', 'event_id', 'actor', 'base_version', 'type', 'text'],
      properties: {
        v: { type: 'integer', enum: [1] },
        task_id: id,
        event_id: id,
        actor: shortName,
        project: { ...shortName, description: '仅 start 可用。所属项目的短名称，用于在任务树中分组' },
        parent_task: { ...id, description: '仅 start 可用。已存在的前置任务 ID，双方均指定项目时必须属于同一项目' },
        subtopic: { ...shortName, description: '当前工作阶段的短标题，可用中文。同一阶段连续沿用' },
        session: { ...id, description: '兼容旧版会话标识，未传 subtopic 时用作分组' },
        parent_id: { ...id, description: 'start 禁用。各方案指向本任务已有的问题或派发节点，结果指向各自的方案，不能代替 ref' },
        subagent: { ...shortName, description: '仅 progress、decision、problem、resolve 可用。填写执行该分支的子智能体名称，其进度与下一步独立于主干' },
        outcome: { type: 'string', enum: ['adopted', 'dropped'], description: '仅 progress、decision、problem、resolve 可用。adopted 代表采纳，dropped 代表舍弃单条路径。resolve 默认采纳' },
        base_version: { ...sequence, description: '创建时为 0，后续使用上次已知版本' },
        type: { type: 'string', enum: ['start', 'progress', 'problem', 'resolve', 'decision', 'ask', 'answer', 'finish'] },
        text,
        detail: { ...text, maxLength: 4000, pattern: '\\S', description: '节点的详细描述，可补充改动、关键报错或指标，省略凭据和长日志' },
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

const server = new Server({ name: 'sitrepd', version }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
// Keep the raw object until the strict application schema can reject every
// extra key. The SDK's default record parser removes '__proto__' silently.
const call = CallToolRequestSchema.extend({
  params: CallToolRequestSchema.shape.params.extend({ arguments: z.unknown().optional() }),
});
server.setRequestHandler(call, async ({ params }) => {
  try {
    if (params.name === 'report_event') {
      return reply(await client.report(parseEvent(params.arguments)));
    }
    if (params.name === 'get_task') {
      const query = getTaskSchema.safeParse(params.arguments);
      if (!query.success) return reply({ error: { code: 'INVALID_QUERY', message: '请提供合法的 task_id 和可选的非负整数 after_seq。' } }, true);
      return reply({ ...await client.get(query.data.task_id, query.data.after_seq) });
    }
  } catch (error) {
    if (error instanceof AppError) {
      const { status, code, message, version } = error;
      return reply({ error: { status, code, message, version } }, true);
    }
    throw error;
  }
  return reply({ error: { code: 'UNKNOWN_TOOL', message: '未知工具。' } }, true);
});

await server.connect(new StdioServerTransport());
