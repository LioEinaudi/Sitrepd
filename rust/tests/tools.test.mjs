import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const rust = resolve(process.env.SITREPD_TEST_RUST || 'rust/target/release/sitrepd-rust' +
  (process.platform === 'win32' ? '.exe' : ''));

test('both MCP servers expose identical tool schemas and structured errors', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sitrepd-schema-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  async function discover(command, prefix) {
    const client = new Client({name:'test',version:'1'});
    try {
      await client.connect(new StdioClientTransport({
        command, args:[...prefix,'mcp','--port','53256','--data-dir',dir],
        env:{HOME:dir, USERPROFILE:dir, SITREPD_AUTO_START:'0'}, cwd:dir,
      }));
      const {tools} = await client.listTools();
      const errors = [];
      for (const [name, args] of [
        ['get_task', {task_id:'..'}], ['get_task', {task_id:'t',after_seq:2**53}],
        ['report_event',{type:'finish',subagent:null}], ['report_event',{v:2}],
        ['report_event',{type:'bad'}], ['unknown',{}],
      ]) {
        const result = await client.callTool({name,arguments:args});
        assert.equal(result.isError,true);
        assert.deepEqual(JSON.parse(result.content[0].text),result.structuredContent);
        errors.push(result.structuredContent);
      }
      return {tools,errors};
    } finally { await client.close(); }
  }
  assert.deepEqual(await discover(rust, []), await discover(process.execPath,[resolve('dist/src/cli.js')]));
});
