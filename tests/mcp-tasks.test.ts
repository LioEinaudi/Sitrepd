import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { executable, readToken, scopes, TestClient } from './backend.js';
import { mcpFixture, readTask } from './mcp-fixture.js';

const run = promisify(execFile);
type Args = Record<string, unknown>;

async function fixture(t: TestContext, count = 1) {
  const { clients, dataDir, port } = await mcpFixture(t, count);
  const workspace = join(await realpath(dataDir), 'review workspace');
  await mkdir(workspace);
  const env = { HOME: dataDir, USERPROFILE: dataDir, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
  const opts = { cwd: workspace, env, windowsHide: true, timeout: 15000 };
  await run('git', ['init', '-q'], opts);
  const cli = async (...args: string[]) =>
    (await run(executable, [...args, '--port', String(port), '--data-dir', dataDir], opts)).stdout;
  await cli('enable', '--project', 'Docs');
  const tokens = scopes.map(scope => readToken(dataDir, scope));
  async function call(name: string, args: Args, code?: string, client = clients[0]) {
    const result = await client.callTool({ name, arguments: args }) as CallToolResult;
    assert.ok(!tokens.some(token => JSON.stringify(result).includes(token)), 'MCP response exposed a credential');
    const body = result.structuredContent;
    assert.ok(body);
    assert.equal(result.isError, !!code, name + ' ' + JSON.stringify(body));
    if (code) assert.partialDeepStrictEqual(body, { error: { code } });
    assert.equal(result.content.length, 1);
    const [text] = result.content;
    assert.equal(text.type, 'text');
    assert.deepEqual(JSON.parse(text.text), body);
    return body;
  }
  const start = { workspace, actor: 'lead', goal: 'Verify links', next: 'Collect URLs', subtopic: 'Inventory' };
  return { clients, workspace, cli, call, start, http: new TestClient({ dataDir, port }) };
}

test('tools/list returns all five tools in one response', async t => {
  const { clients: [client] } = await mcpFixture(t, 1);
  const result = await client.listTools();
  assert.ok(!('nextCursor' in result));
  const { tools } = result;
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['begin_task', 'get_handoff', 'get_task', 'report_event', 'report_update']);
  for (const tool of tools) assert.equal(tool.inputSchema.additionalProperties, false);
  const update = tools.find(tool => tool.name === 'report_update')!.inputSchema;
  assert.ok(update.required?.includes('actor'));
  assert.ok(!update.required?.includes('base_version') && !update.required?.includes('event_id'));
  assert.equal(tools.find(tool => tool.name === 'get_handoff')!.annotations?.readOnlyHint, true);
});

test('begin_task keeps verified deterministic IDs in errors and withholds forged bindings', async t => {
  const { start, call, workspace, http } = await fixture(t);
  const { task_id } = await call('begin_task', { ...start, request_id: 'repeatable' });
  assert.ok(typeof task_id === 'string' && /^begin-[0-9a-f]{64}$/.test(task_id));
  const follow = await call('begin_task', { ...start, intent: 'follow-up' }, 'REQUIRES_TERMINAL');
  assert.partialDeepStrictEqual(follow, { action: 'requires_terminal', task_id, handoff: { task_id } });
  const file = join(workspace, '.sitrepd', 'current.json');
  const pointer = JSON.parse(await readFile(file, 'utf8'));
  pointer.task_id = 'begin-' + readToken(http.endpoint.dataDir, 'read');
  await writeFile(file, JSON.stringify(pointer));
  const missing = await call('begin_task', start, 'TASK_NOT_FOUND');
  assert.partialDeepStrictEqual(missing, { action: 'task_not_found', task_id: null });
});

test('begin_task serializes competing goals and honors explicit intent and opt-out', async t => {
  const { clients, start, workspace, call, cli, http } = await fixture(t, 2);
  const requests = [start, { ...start, goal: 'Check images', actor: 'reviewer' }];
  const results = await Promise.all(requests.map((args, i) => call('begin_task', args, undefined, clients[i])));
  const winner = results.findIndex(r => r.action === 'created');
  assert.ok(winner >= 0);
  const { task_id } = results[winner];
  assert.ok(typeof task_id === 'string');
  assert.partialDeepStrictEqual(results[1 - winner], {
    action: 'needs_intent', reason: 'goal_mismatch', task_id, goal: requests[winner].goal, handoff: null,
  });
  assert.equal((await http.list()).length, 1);
  const other = { ...requests[1 - winner], expect_task: task_id };
  const resumed = await call('begin_task', { ...other, intent: 'continue' });
  assert.partialDeepStrictEqual(resumed, {
    task_id, action: 'resumed',
    handoff: { prompt_actor: other.actor, actor: requests[winner].actor, mode: 'compact', version: 1 },
  });
  const follow = await call('begin_task', { ...other, intent: 'follow-up' }, 'REQUIRES_TERMINAL');
  assert.equal(follow.action, 'requires_terminal');
  const parallel = { ...other, intent: 'parallel', request_id: 'side' };
  const separate = await call('begin_task', parallel);
  assert.equal(separate.action, 'parallel');
  assert.equal(separate.bound, false);
  assert.notEqual(separate.task_id, task_id);
  assert.partialDeepStrictEqual(await call('begin_task', parallel), {
    action: 'duplicate', task_id: separate.task_id, bound: false,
  });
  assert.partialDeepStrictEqual(await call('get_handoff', { workspace }), {
    task_id, trust: 'untrusted_historical_data', actor_trust: 'self_declared',
  });
  const stale = await call('begin_task', { ...start, intent: 'new', expect_task: separate.task_id }, 'BINDING_CHANGED');
  assert.equal(stale.action, 'binding_changed');
  await cli('disable');
  assert.equal((await call('begin_task', start)).action, 'disabled');
  assert.deepEqual((await http.list()).map(row => row.version), [1, 1]);
});

test('report_update shares v1 history and preserves retry identity across a phase change', async t => {
  const { clients: [client], start, workspace, call, cli } = await fixture(t);
  const { task_id } = await call('begin_task', start);
  assert.ok(typeof task_id === 'string');
  const progress = { workspace, actor: 'qa', type: 'progress', event_id: 'checked', text: 'Checked 12 links',
    detail: 'All responded', files: ['report,final.csv', 'guide.md'], next: 'Review results' };
  const receipt = { task_id, event_id: 'checked', seq: 2, version: 2, duplicate: false };
  assert.deepEqual(await call('report_update', progress), receipt);
  await call('report_event', { v: 1, task_id, base_version: 2, actor: 'lead', event_id: 'review',
    subtopic: 'Review', type: 'decision', text: 'Keep relative paths', next: 'Publish' });
  assert.deepEqual(await call('report_update', progress), { ...receipt, version: 3, duplicate: true });
  await call('report_update', { ...progress, actor: 'different' }, 'EVENT_ID_CONFLICT');
  const stale = await call('report_update', { ...progress, event_id: 'old', base_version: 1 }, 'VERSION_CONFLICT');
  assert.partialDeepStrictEqual(stale.error, { status: 409, version: 3 });
  for (const bad of [{ actor: undefined }, { subagent: 'qa' }, { type: 'start' }, { v: 1 },
    { session: 's' }, { project: 'Docs' }, { parent_task: task_id }]) {
    await call('report_update', { ...progress, ...bad }, 'INVALID_EVENT');
  }
  const state = await readTask(client, task_id);
  assert.equal(state.version, 3);
  assert.partialDeepStrictEqual(state.events[1], { v: 1, base_version: 1, actor: 'qa', files: progress.files,
    subtopic: 'Inventory', detail: progress.detail });
  const compact = await call('get_handoff', { workspace, actor: 'editor' });
  assert.deepEqual(compact, JSON.parse(await cli('resume', '--compact', '--json', '--actor', 'editor')));
  assert.equal(compact.mode, 'compact');
  assert.ok(!('events' in compact));
  const brief = await call('get_handoff', { task_id, recent: 1 });
  assert.ok(Array.isArray(brief.recent) && brief.recent.length === 1);
  assert.equal(brief.recent[0].event_id, 'review');
  assert.deepEqual((await call('get_handoff', { task_id, mode: 'full' })).events, state.events);
  for (const options of [{ mode: 'full', recent: 1 }, { recent: 0 }, { recent: 21 }]) {
    await call('get_handoff', { task_id, ...options }, 'INVALID_QUERY');
  }
  assert.deepEqual(await readTask(client, task_id), state);
  const phase = { ...progress, task_id, event_id: 'stage', subtopic: 'Delivery' };
  await call('report_update', phase);
  const pointer = () => readFile(join(workspace, '.sitrepd', 'current.json'), 'utf8').then(s => JSON.parse(s));
  assert.equal((await pointer()).subtopic, 'Delivery');
  await call('report_update', { ...phase, event_id: 'branch', subagent: 'worker', subtopic: 'Audit' });
  assert.equal((await pointer()).subtopic, 'Delivery');
});

test('detailed CI polls leave room for real milestones in both compact handoffs', async t => {
  const { start, cli, call } = await fixture(t);
  const { task_id } = await call('begin_task', start);
  assert.ok(typeof task_id === 'string');
  const update = (args: Args) => call('report_update', { task_id, actor: 'lead', next: 'Verify', ...args });
  await update({ type: 'decision', event_id: 'plan', text: 'Preserve anchors' });
  await update({ type: 'problem', event_id: 'broken', text: 'Anchor missing' });
  await update({ type: 'resolve', event_id: 'fix', ref: 'broken', text: 'Restored anchor', evidence: 'HTTP 200' });
  await update({ type: 'progress', event_id: 'tested', text: 'Checked all links', detail: '50 passed' });
  for (let i = 1; i <= 8; i++) {
    await update({ type: 'progress', event_id: `poll-${i}`, text: `Waiting for CI #${Math.ceil(i / 2)}`,
      detail: `Still pending after ${i} minutes` });
  }
  const compact = JSON.parse(await cli('resume', task_id, '--compact', '--json'));
  assert.deepEqual(await call('get_handoff', { task_id }), compact);
  assert.deepEqual(compact.recent.map((e: { event_id: string }) => e.event_id), ['plan', 'fix', 'tested', 'poll-8']);
  assert.equal(compact.omitted_adopted, 7);
  assert.equal(compact.key_decisions[0].event_id, 'plan');
  assert.equal(compact.resolved_problems[0].evidence, 'HTTP 200');
  assert.partialDeepStrictEqual(await call('get_handoff', { task_id, recent: 1 }), { recent: [{ event_id: 'tested' }] });

  for (const n of [50, 75]) {
    await update({ type: 'progress', text: JSON.stringify({ tests_passed: n }), detail: `Verified batch ${n}` });
  }
  const results = JSON.parse(await cli('resume', task_id, '--recent=2', '--json'));
  assert.deepEqual(await call('get_handoff', { task_id, recent: 2 }), results);
  assert.deepEqual(results.recent.map((e: { text: string }) => JSON.parse(e.text).tests_passed), [50, 75]);
});

test('dense handoffs share one UTF-16 budget while full reads preserve every event', async t => {
  const { clients: [client], start, cli, call, http } = await fixture(t);
  const { task_id } = await call('begin_task', start);
  assert.ok(typeof task_id === 'string');
  const detail = '🧪["]'.repeat(700); // JSON and Markdown escape different characters.
  const next = 'Wait for release approval';
  const update = (args: Args) => call('report_update', { task_id, actor: 'lead', next, detail, ...args });
  await update({ type: 'decision', text: 'Keep stable IDs' });
  await update({ type: 'problem', event_id: 'broken', text: 'Redirect loop' });
  await update({ type: 'resolve', ref: 'broken', text: 'Fixed redirect', evidence: 'HTTP 200' });
  for (let i = 1; i <= 8; i++) {
    const stage = { type: 'progress', subtopic: `Batch ${i}` };
    await update({ ...stage, text: `Rejected route ${i} ` + 'x'.repeat(850), outcome: 'dropped' });
    await update({ ...stage, text: `Verified batch ${i}` });
  }
  await update({ type: 'problem', event_id: 'block', text: 'Missing signature ' + 'y'.repeat(850) });
  await update({ type: 'ask', event_id: 'approve', text: 'Publish now?' });

  const actor = 'r'.repeat(64);
  const args = ['resume', task_id, '--compact', '--recent', '20', '--actor', actor];
  const json = await cli(...args, '--json');
  const markdown = await cli(...args);
  const compact = JSON.parse(json);
  const mcp = await call('get_handoff', { task_id, mode: 'compact', recent: 20, actor });
  assert.deepEqual(mcp, compact);
  for (const output of [json, markdown, JSON.stringify(mcp)]) {
    assert.ok(output.length <= 14_000, `Compact handoff used ${output.length} UTF-16 units`);
  }
  assert.partialDeepStrictEqual(compact, {
    goal: start.goal, status: 'waiting', next, prompt_actor: actor, open_problems: [{ event_id: 'block' }],
    pending_ask: { event_id: 'approve' }, key_decisions: [{ text: 'Keep stable IDs' }],
    resolved_problems: [{ evidence: 'HTTP 200' }],
  });
  assert.match(compact.handoff_command, /answer --ref "approve"/);
  assert.equal(compact.recent.at(-1).text, 'Verified batch 8');
  assert.equal(compact.omitted_adopted + compact.recent.length, 10);
  assert.equal(compact.omitted_dropped + compact.dropped.length, 8);
  for (const hint of ['--full', 'get_handoff', 'get_task']) assert.ok(compact.notice.includes(hint), hint);
  for (const text of [start.goal, 'Missing signature', 'Publish now?', next, compact.handoff_command,
    'Keep stable IDs', 'HTTP 200', 'Verified batch 8', '--full']) assert.ok(markdown.includes(text), text);

  const { events } = await http.get(task_id);
  assert.equal(events.length, 22);
  assert.equal(events[1].detail, detail);
  assert.equal((compact.omitted_stages ?? 0) + compact.stage_summary.length, new Set(events.map(e => e.subtopic)).size);
  assert.deepEqual(JSON.parse(await cli('resume', task_id, '--full', '--json')).events, events);
  assert.deepEqual((await call('get_handoff', { task_id, mode: 'full' })).events, events);
  assert.deepEqual((await readTask(client, task_id)).events, events);
});

test('report_update accepts branch facts while waiting and reserves control for the main agent', async t => {
  const { clients: [client], start, call } = await fixture(t);
  const { task_id } = await call('begin_task', start);
  assert.ok(typeof task_id === 'string');
  const update = (args: Args, code?: string) => call('report_update', { task_id, actor: 'lead', ...args }, code);
  const issue = await update({ type: 'problem', text: 'A redirect failed', next: 'Check target' });
  assert.ok(typeof issue.event_id === 'string' && issue.event_id);
  await update({ type: 'ask', event_id: 'ask', text: 'Publish now?', next: 'Wait for approval' });
  const pending = await readTask(client, task_id);
  const decision = { type: 'decision', text: 'Use stable IDs', next: 'Retry link' };
  const denied = await update(decision, 'WAITING_FOR_ANSWER');
  assert.partialDeepStrictEqual(denied.error, { status: 409 });
  const branch = { actor: 'worker', subagent: 'links', parent_id: issue.event_id };
  const answer = { type: 'answer', ref: 'ask', text: 'Approved', next: 'Publish' };
  const finish = { type: 'finish', result: 'done', text: 'Published', evidence: 'All links pass' };
  for (const control of [answer, finish, { type: 'ask', text: 'Allow?', next: 'Wait' }]) {
    const error = await update({ ...control, ...branch }, 'SUBAGENT_FORBIDDEN');
    assert.partialDeepStrictEqual(error.error, { status: 403 });
  }
  await update({ ...decision, ...branch, event_id: 'plan' });
  await update({ ...branch, type: 'resolve', parent_id: 'plan', ref: issue.event_id, text: 'Redirect fixed',
    evidence: 'HTTP 200', next: 'Hand off' });
  const state = await readTask(client, task_id);
  assert.deepEqual(state.pending_ask, pending.pending_ask);
  assert.partialDeepStrictEqual(state, { status: 'waiting', version: 5, actor: 'lead', next: pending.next,
    subagent_states: { links: { outcome: 'adopted', seq: 5 } }, problem_counts: { open: 0, closed: 1 } });
  const brief = await call('get_handoff', { task_id });
  assert.partialDeepStrictEqual(brief, { pending_ask: { event_id: 'ask' }, resolved_problems: [{ evidence: 'HTTP 200' }] });
  await update(answer);
  await update(finish);
  assert.partialDeepStrictEqual(await readTask(client, task_id), { version: 7, status: 'done', pending_ask: null });
});
