import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { executable, freePort } from '../../dist/tests/backend.js';

// The archived v0.2.0 MCP tool declarations are independent of Rust's embedded schema.
const archive = new URL('../../tests/fixtures/v0.2.0-tools.json', import.meta.url);
const archivedTools = JSON.parse(await readFile(archive, 'utf8'));

test('MCP adds only method support to the v0.2.0 schemas and preserves exact rejections', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sitrepd-schema-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const client = new Client({ name: 'schema-test', version: '1' });
  try {
    const port = await freePort();
    assert.notEqual(port, 4317);
    await client.connect(new StdioClientTransport({
      command: executable, args: ['mcp', '--port', String(port), '--data-dir', dir],
      env: { HOME: dir, USERPROFILE: dir, SITREPD_AUTO_START: '0' }, cwd: dir,
    }));
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(), ['begin_task', 'get_handoff', 'get_task', 'report_event', 'report_update']);
    assert.deepEqual(archivedTools.map(tool => tool.name).sort(), ['get_task', 'report_event']);
    const tool = name => tools.find(tool => tool.name === name);
    assert.deepEqual(tool('get_task'), archivedTools.find(tool => tool.name === 'get_task'));
    const expected = structuredClone(archivedTools.find(tool => tool.name === 'report_event'));
    const fields = expected.inputSchema.properties;
    fields.type.enum.push('method');
    for (const field of [fields.subagent, fields.outcome]) {
      field.description = field.description.replace('resolve 可用', 'resolve、method 可用');
    }
    assert.deepEqual(tool('report_event'), expected);
    const update = tool('report_update').inputSchema.properties;
    assert.deepEqual(update.type.enum, fields.type.enum.filter(type => type !== 'start'));
    assert.equal(update.subagent.description, fields.subagent.description);
    assert.equal(update.outcome.description, fields.outcome.description);
    const reject = async (name, args, error) => {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, true);
      assert.deepEqual(result.structuredContent, { error });
      assert.equal(result.content.length, 1);
      assert.equal(result.content[0].type, 'text');
      assert.deepEqual(JSON.parse(result.content[0].text), { error });
    };
    const badQuery = { code: 'INVALID_QUERY', message: '请提供合法的 task_id 和可选的非负整数 after_seq。' };
    await reject('get_task', { task_id: '..' }, badQuery);
    for (const after_seq of [-1, 1.5, '1', 2 ** 53, null]) {
      await reject('get_task', { task_id: 't', after_seq }, badQuery);
    }
    await reject('get_task', { task_id: 't', ['__proto__']: true }, badQuery);
    for (const type of ['ask', 'answer', 'finish']) {
      await reject('report_event', { type, subagent: null }, {
        status: 403, code: 'SUBAGENT_FORBIDDEN',
        message: '子 Agent 不能直接结束主任务或变更主任务待答状态，请提交分支进展并由主 Agent 汇总',
      });
    }
    await reject('report_event', { v: 2 }, {
      status: 400, code: 'UNSUPPORTED_VERSION', message: '仅支持协议 v=1',
    });
    await reject('report_event', { type: 'bad' }, {
      status: 400, code: 'INVALID_EVENT', message: '请检查字段 type 的类型、长度或取值',
    });
    await reject('unknown', {}, { code: 'UNKNOWN_TOOL', message: '未知工具。' });
  } finally {
    await client.close();
  }
});
