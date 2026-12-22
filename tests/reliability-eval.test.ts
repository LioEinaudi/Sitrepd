import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync, linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { isDeepStrictEqual, promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { ReportEvent, StoredEvent } from '../web/types.js';
import { executable, forward, freePort, readToken, relayProof, scopes, TestClient } from './backend.js';
import { mcpFixture } from './mcp-fixture.js';

const read = (path: string) => readFileSync(path, 'utf8');
const canary = 'ghp_' + 'X'.repeat(36);
const defects = {
  duplicates: 0, lost_eligible_events: 0, wrong_task_bindings: 0, unauthorized_transitions: 0,
  bad_replays: 0, secret_disclosures: 0, forced_continuations: 0,
};
const recovery = {
  outage: false, process_restart: false, daemon_restart: false, guarded_rebase: false,
  compaction: false, session_switch: false, parallel: false,
};
const latency = { cli: [] as number[], mcp: [] as number[] };
const overhead: Record<string, unknown> = {};
const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
function measure(s: string) {
  return { utf16: s.length, bytes: bytes(s), approx_tokens: Math.ceil(bytes(s) / 4) };
}
function percentiles(samples: number[]) {
  const sorted = samples.toSorted((a, b) => a - b);
  const p = (q: number) => Math.round(sorted[Math.ceil(samples.length * q) - 1]);
  return { n: samples.length, p50: p(.50), p95: p(.95), p99: p(.99) };
}

type Fault = 'none' | 'lookup' | 'first-receipt' | 'all-receipts' | 'interrupt' | 'interrupt-rebase';
async function fixture(t: TestContext) {
  const service = await mcpFixture(t, 0);
  const backend = new TestClient(service);
  const dataDir = realpathSync(service.dataDir);
  const workspace = join(dataDir, 'workspace');
  mkdirSync(workspace);
  const outbox = join(dataDir, 'outbox');
  const entries = () => existsSync(outbox) ? readdirSync(outbox).filter(n => n.endsWith('.json')).sort() : [];
  const pointer = join(workspace, '.sitrepd/current.json');
  const port = await freePort();
  const attempts: string[] = [];
  const revisions: { created_ms: number; event: ReportEvent }[] = [];
  const fault = { mode: 'none' as Fault, clock: undefined as number | undefined, conflicts: 0 };
  let barrier: (() => Promise<void>) | undefined;
  function holdSnapshots(count: number) {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    barrier = async () => {
      if (--count === 0) {
        barrier = undefined;
        release();
      }
      await gate;
    };
    return release;
  }

  // Prove the relay on the same socket as each request. The real daemon still
  // validates the payload and decides every receipt and version conflict.
  const relay = createServer(async (req, res) => {
    if (relayProof(req, res, dataDir)) return;
    const snapshot = req.url?.startsWith('/api/tasks/');
    if (snapshot && fault.mode === 'lookup') return res.destroy();
    const body = req.method === 'POST' ? await text(req) : undefined;
    if (body) {
      attempts.push(body);
      if (fault.mode === 'interrupt') return res.destroy(); // read POST, lose it before commit
      if (fault.mode === 'interrupt-rebase' && JSON.parse(body).base_version === 2) {
        // Inspect at POST time, before the sender can see any transport failure.
        for (const path of entries()) {
          const { created_ms, event } = JSON.parse(read(join(outbox, path)));
          revisions.push({ created_ms, event });
        }
        return res.destroy();
      }
    }
    const response = await forward(req, backend, body);
    const data = await response.json();
    if (req.url === '/api/health/full') data.port = port;
    if (req.url === '/api/tasks' && fault.clock !== undefined) data.server_time = fault.clock;
    if (snapshot && barrier) await barrier();
    if (data.error?.code === 'VERSION_CONFLICT') fault.conflicts++;
    if (body && (fault.mode === 'all-receipts' || fault.mode === 'first-receipt')) {
      if (fault.mode === 'first-receipt') fault.mode = 'none';
      return res.destroy();
    }
    res.writeHead(response.status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
  }).listen(port, '127.0.0.1');
  await once(relay, 'listening');
  t.after(() => new Promise<void>(resolve => relay.close(() => resolve())));

  const env = {
    HOME: dataDir, USERPROFILE: dataDir, TEMP: dataDir, TMP: dataDir, TMPDIR: dataDir,
    SITREPD_PORT: String(port), SITREPD_DATA_DIR: dataDir, SITREPD_AUTO_START: '0',
  };
  const secrets = [canary, ...scopes.map(scope => readToken(dataDir, scope))];
  function screen(value: string) {
    defects.secret_disclosures += secrets.filter(secret => value.includes(secret)).length;
    assert.equal(defects.secret_disclosures, 0, 'sensitive data in output or outbox');
  }
  async function run(...args: string[]) {
    const start = performance.now();
    const result = await promisify(execFile)(executable, args, {
      cwd: workspace, windowsHide: true, timeout: 20_000,
      env: { ...env, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    }).then(output => ({ ...output, code: 0 }), (error: { code: number; stdout: string; stderr: string }) => error);
    latency.cli.push(performance.now() - start);
    screen(result.stdout + result.stderr);
    return result;
  }
  async function cli(...args: string[]) {
    const result = await run(...args);
    assert.equal(result.code, 0, result.stderr);
    return result.stdout;
  }
  async function rejected(...args: string[]) {
    const result = await run(...args, '--json');
    assert.equal(result.code, 1);
    return JSON.parse(result.stderr).error;
  }
  // Each invocation starts and closes its own host session. Measure the actual
  // SDK JSON-RPC envelope separately from its structured handoff payload.
  async function mcp(name: string, args: Record<string, unknown>, fail = false) {
    const client = new Client({ name: 'reliability', version: '1' });
    const transport = new StdioClientTransport({ command: executable, args: ['mcp'], cwd: workspace, env });
    await client.connect(transport);
    try {
      const receive = transport.onmessage!;
      let envelopeBytes = 0;
      transport.onmessage = message => {
        if ('result' in message) envelopeBytes = bytes(JSON.stringify(message) + '\n');
        receive(message);
      };
      const start = performance.now();
      const result = await client.callTool({ name, arguments: name === 'report_event' ? args : { workspace, ...args } });
      latency.mcp.push(performance.now() - start);
      screen(JSON.stringify(result));
      assert.equal(result.isError, fail, name);
      const payload = result.structuredContent as Record<string, unknown>;
      assert.ok(envelopeBytes > bytes(JSON.stringify(payload)));
      return { payload, envelopeBytes };
    } finally {
      await client.close();
    }
  }
  const doctor = async (cmd = 'doctor') => JSON.parse(await cli(cmd, '--json')).reporting;
  const flush = () => cli('flush', '--workspace', workspace, '--json');
  const start = (task: string) => cli('start', 'Investigate', '--task', task, '--event-id', 'dispatch',
    '--actor', 'lead', '--subtopic', 'Audit', '--next', 'Inspect', '--no-open');
  const progress = (task: string, id: string, ...flags: string[]) =>
    ['progress', 'Measured ' + id, '--task', task, '--actor', flags.includes('--subagent') ? id : 'lead', '--event-id', id,
      '--parent', 'dispatch', '--next', 'Compare', ...flags];
  async function queue(task: string, event: string, ...flags: string[]) {
    fault.mode = 'interrupt';
    const before = attempts.length;
    const error = await rejected(...progress(task, event, ...flags));
    fault.mode = 'none';
    assert.partialDeepStrictEqual(error, { delivery: 'unconfirmed', queued: true, retryable: true,
      task_id: task, event_id: event });
    assert.deepEqual(attempts.slice(before), Array(3).fill(attempts[before]));
    return JSON.parse(attempts[before]);
  }
  async function history(task: string, ids: string[]) {
    const state = await backend.get(task);
    const committed = state.events.map(event => event.event_id);
    defects.duplicates += committed.length - new Set(committed).size;
    defects.lost_eligible_events += ids.filter(id => !committed.includes(id)).length;
    defects.bad_replays += committed.filter(id => !ids.includes(id)).length;
    defects.wrong_task_bindings += state.events.filter(event => event.task_id !== task).length;
    assert.deepEqual(committed, ids);
    assert.equal(state.version, ids.length);
    return state;
  }
  await cli('enable', '--generic', '--hooks', '--port', String(port), '--data-dir', dataDir);
  return { backend, restart: service.restart, workspace, outbox, pointer, entries, fault, holdSnapshots,
    attempts, revisions, screen, cli, run, rejected, mcp, doctor, flush, start, progress, queue, history };
}

function investigation(task_id: string): ReportEvent[] {
  const events: ReportEvent[] = read('demo/method.ndjson').trim().split(/\r?\n/).map(line => {
    const event = JSON.parse(line);
    if (['m1', 'r1'].includes(event.event_id)) event.subagent = 'index';
    return { ...event, task_id };
  });
  const common = { v: 1 as const, task_id, actor: 'lead', subtopic: 'Order history', parent_id: 'fix' };
  events.push({ ...common, event_id: 'choice', type: 'decision', text: 'Ship batching and remove the index',
    next: 'Check the sign-off', base_version: events.length });
  events.push({ ...common, event_id: 'end', type: 'finish', text: 'Approved for closure',
    result: 'done', evidence: 'Pagination passed and p95 stayed below 300 ms', base_version: events.length });
  return events;
}

function missing(expected: ReportEvent[], actual: StoredEvent[]) {
  return expected.filter(want => !actual.some(({ seq, received_at, ...event }) =>
    seq === want.base_version + 1 && isDeepStrictEqual(event, want)));
}

async function checkpoints(t: TestContext) {
  const { workspace, cli, mcp, doctor, backend, history, pointer } = await fixture(t);
  const task_id = 'method-latency';
  const manifest = investigation(task_id);
  const rules = read(join(workspace, 'AGENTS.md')).trimEnd();
  assert.match(rules, /sitrepd begin .*--intent auto/);
  assert.ok(bytes(rules) <= 3072);
  overhead.instructions = measure(rules);
  assert.equal((await doctor()).hooks.generic, 'degraded_hooks');
  for (const path of ['.agents/hooks.json', '.codex/hooks.json', '.claude/settings.local.json']) {
    assert.ok(!existsSync(join(workspace, path)));
  }

  for (const { v, task_id, base_version, type, text, actor, subtopic, ...fields } of manifest) {
    if (fields.event_id === 'fix') {
      // A fresh host takes over without passing a stage or using begin.
      const { payload } = await mcp('report_update', { task_id, type, text, actor, ...fields });
      assert.partialDeepStrictEqual(payload, { task_id, event_id: 'fix', duplicate: false });
    } else {
      const flags = Object.entries(fields).flatMap(([k, value]) =>
        ['--' + (k === 'parent_id' ? 'parent' : k.replaceAll('_', '-')), String(value)]);
      const output = await cli(type, text, '--task', task_id, '--actor', actor, '--subtopic', subtopic!, ...flags,
        ...(type === 'start' ? ['--no-open'] : ['--json']));
      assert.partialDeepStrictEqual(JSON.parse(output.split('\n')[0]), { task_id, event_id: fields.event_id, duplicate: false });
    }
    if (fields.event_id === 'm2') {
      const json = await cli('resume', task_id, '--compact', '--json');
      const md = await cli('resume', task_id, '--compact');
      const { payload, envelopeBytes } = await mcp('get_handoff', { task_id });
      for (const compact of [JSON.parse(json), payload]) {
        assert.partialDeepStrictEqual(compact, { task_id, version: 5, omitted_methods_without_outcome: 0,
          methods_without_outcome: [{ seq: 5, event_id: 'm2', parent_id: 'p1', text }] });
        assert.equal(compact.methods_without_outcome.length, 1);
        assert.ok(!compact.recent.some((e: StoredEvent) => e.event_id === 'm2'));
      }
      assert.ok(md.includes('m2') && md.includes('p1') && md.includes(text));
      assert.equal(md.split('```sh').length, 2);
      const hint = md.split('\n').find(line => line.includes('`progress`') && line.includes('`method`'));
      assert.ok(hint);
      overhead.reporting_hint = measure(hint);
      overhead.handoff = { cli_json: measure(json), cli_markdown: measure(md),
        mcp_payload: measure(JSON.stringify(payload)), mcp_envelope_bytes: envelopeBytes };
      recovery.compaction = Math.max(json.length, md.length, JSON.stringify(payload).length) <= 14_000;
    }
  }
  const state = await history(task_id, manifest.map(e => e.event_id));
  const gaps = missing(manifest, state.events);
  const by_type = Object.fromEntries([...new Set(manifest.map(e => e.type))].map(type => {
    const expected = manifest.filter(e => e.type === type).length;
    const correct = expected - gaps.filter(e => e.type === type).length;
    return [type === 'progress' ? 'linked_progress' : type, { correct, expected, rate: correct / expected }];
  }));
  const fix = state.events.find(e => e.event_id === 'fix');
  recovery.session_switch = fix?.actor === 'lead' && fix.subtopic === 'Order history' && (await backend.list()).length === 1;
  defects.wrong_task_bindings += Number(JSON.parse(read(pointer)).task_id !== task_id);
  assert.deepEqual(gaps, []);
  assert.equal(state.status, 'done');

  // Only this harness has the manifest. Omit a decision and compact the
  // resulting shorter history without making Sitrepd infer the missing fact.
  const negative = investigation('omitted');
  negative.at(-1)!.base_version--;
  const submitted = negative.filter(e => e.event_id !== 'choice');
  for (const event of submitted) await backend.report(event);
  await cli('resume', 'omitted', '--compact', '--json');
  const omitted = missing(negative, (await history('omitted', submitted.map(e => e.event_id))).events);
  assert.deepEqual(omitted.map(e => e.event_id), ['choice']);
  return { by_type, overall: (manifest.length - gaps.length) / manifest.length, omitted: omitted.length };
}

async function reminders(t: TestContext) {
  const { cli, start, doctor, workspace, fault, backend } = await fixture(t);
  await cli('enable', '--hooks');
  await start('check-hooks');
  const updated = Date.parse((await backend.get('check-hooks')).updated_at);
  fault.clock = updated + 1_800_000;
  const healthy = await doctor();
  assert.equal(healthy.state, 'healthy');
  assert.deepEqual(healthy.hooks, { codex: 'configured', claude: 'configured', agy: 'start_only', generic: 'degraded_hooks' });
  fault.clock++;
  assert.partialDeepStrictEqual(await doctor('status'), { state: 'silent', task_status: 'running', age_ms: 1_800_001 });

  const installed = ['.codex/hooks.json', '.claude/settings.local.json', '.agents/hooks.json'].map(path => {
    const config = JSON.parse(read(join(workspace, path)));
    return Object.keys(config.sitrepd ?? config.hooks);
  });
  const perTool = installed.flat().filter(name => /tool/i.test(name)).length;
  overhead.per_tool_hooks = perTool;
  assert.equal(perTool, 0);
  for (const name of ['session-start', 'compact', 'resume', 'stop', 'agy']) {
    const output = await cli('hook', ...(name === 'agy'
      ? ['session-start', '--host', 'agy', '--workspace', workspace] : [name]), '--managed-v1');
    const value = JSON.parse(output);
    const message: string = name === 'stop' ? value.systemMessage : name === 'agy'
      ? value.injectSteps[0].systemMessage.systemMessage : value.hookSpecificOutput.additionalContext;
    const expected = name === 'stop' ? { systemMessage: message }
      : name === 'agy' ? { injectSteps: [{ systemMessage: { systemMessage: message } }] }
      : { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: message } };
    defects.forced_continuations += Number(!isDeepStrictEqual(value, expected));
    assert.ok(message && bytes(message) <= (name === 'stop' ? 192 : 384), name);
    overhead[name] = { ...measure(message), json_bytes: bytes(output) };
  }
  defects.unauthorized_transitions += Number((await backend.get('check-hooks')).version !== 1);
}

async function receipts(t: TestContext) {
  const { cli, mcp, rejected, run, progress, attempts, pointer, entries, fault, start, flush, doctor, history, outbox } =
    await fixture(t);
  const id = 'delivery';
  await start(id);
  const pin = read(pointer);
  attempts.length = 0;
  fault.mode = 'lookup';
  const early = await rejected(...progress(id, 'early'));
  assert.equal(early.delivery, 'not_sent');
  assert.equal(attempts.length, 0);
  assert.ok(!existsSync(outbox));

  fault.mode = 'first-receipt';
  const receipt = await cli(...progress(id, 'first'), '--json');
  assert.deepEqual(attempts, [attempts[0], attempts[0]]);
  overhead.progress = { payload_bytes: bytes(attempts[0]), cli_receipt_bytes: bytes(receipt) };
  assert.equal(JSON.parse(receipt).duplicate, true);
  recovery.outage = (await history(id, ['dispatch', 'first'])).version === 2;

  fault.mode = 'all-receipts';
  const lost = await rejected(...progress(id, 'lost'));
  assert.partialDeepStrictEqual(lost, { delivery: 'unconfirmed', queued: true, retryable: true,
    task_id: id, event_id: 'lost', base_version: 2 });
  assert.deepEqual(attempts.slice(2), Array(3).fill(attempts[2]));
  const files = entries();
  assert.equal(files.length, 1);
  assert.match(files[0], /^[0-9a-f]{32}\.json$/);
  assert.deepEqual(JSON.parse(read(join(outbox, files[0]))).event, JSON.parse(attempts[2]));
  fault.mode = 'none';
  const pending = await doctor();
  assert.equal(pending.state, 'healthy');
  assert.partialDeepStrictEqual(pending.delivery, { state: 'pending_delivery', pending_count: 1 });
  assert.ok(!JSON.stringify(pending).includes(files[0]) && !JSON.stringify(pending).includes('Measured'));
  await cli('resume', id, '--compact', '--json');
  await mcp('get_handoff', { task_id: id });
  await doctor('status');
  assert.deepEqual(entries(), files);
  assert.equal(attempts.length, 5);
  await flush();
  await history(id, ['dispatch', 'first', 'lost']);
  recovery.process_restart = !entries().length && read(pointer) === pin;

  // Creation can be verified after an ambiguous receipt but never replayed
  // or used to rebind the workspace. Control events always need a live caller.
  fault.mode = 'all-receipts';
  const created = await run('start', 'Parallel investigation', '--task', 'parallel', '--event-id', 'create',
    '--actor', 'lead', '--next', 'Inspect', '--no-open');
  assert.equal(created.code, 1);
  assert.equal((await doctor()).delivery.verification_count, 1);
  const before = attempts.length;
  fault.mode = 'none';
  await flush();
  defects.bad_replays += attempts.length - before;
  await history('parallel', ['create']);
  assert.equal(read(pointer), pin);
  assert.deepEqual(entries(), []);

  // An absent creation stays blocked until an explicit, identical start.
  // Neither flush may issue a POST, including after a manual retry.
  const manual = ['start', 'Manual retry', '--task', 'manual', '--actor', 'lead', '--next', 'Inspect',
    '--event-id', 'dispatch', '--no-open', '--no-bind'];
  fault.mode = 'interrupt';
  assert.equal((await run(...manual)).code, 1);
  assert.equal((await doctor()).delivery.verification_count, 1);
  fault.mode = 'none';
  attempts.length = 0;
  assert.deepEqual(JSON.parse(await flush()).reasons, ['TASK_NOT_FOUND']);
  assert.equal((await doctor()).delivery.blocked_count, 1);
  for (const changed of [manual.filter(arg => !['--event-id', 'dispatch'].includes(arg)),
    manual.with(1, 'Different goal')]) {
    const denied = await run(...changed);
    assert.equal(denied.code, 1);
    assert.match(denied.stderr, /PENDING_DELIVERY/);
  }
  assert.deepEqual(attempts, []);
  await cli(...manual, '--base-version', '0');
  assert.equal((await doctor()).delivery.state, 'clear');
  attempts.length = 0;
  assert.equal(JSON.parse(await flush()).confirmed, 0);
  assert.deepEqual(attempts, []);
  assert.deepEqual(entries(), []);
  assert.equal(read(pointer), pin);
  await cli(...progress('manual', 'resolved'));
  await history('manual', ['dispatch', 'resolved']);

  const duplicate = manual.with(3, 'duplicate-start');
  fault.mode = 'all-receipts';
  assert.match((await run(...duplicate)).stderr, /queued=true/);
  fault.mode = 'none';
  assert.equal(JSON.parse((await cli(...duplicate)).split('\n')[0]).duplicate, true);
  assert.equal((await doctor()).delivery.state, 'clear');
  await history('duplicate-start', ['dispatch']);

  const begin = { goal: 'Independent audit', actor: 'lead', next: 'Inspect', intent: 'parallel',
    request_id: 'manual-repeat', expect_task: id };
  fault.mode = 'all-receipts';
  const lostBegin = await mcp('begin_task', begin, true);
  assert.equal(lostBegin.payload.queued, true);
  fault.mode = 'none';
  const retried = await mcp('begin_task', begin);
  assert.equal(retried.payload.task_id, lostBegin.payload.task_id);
  assert.equal((await doctor()).delivery.state, 'clear');
  await history(String(retried.payload.task_id), ['begin']);
  assert.equal(read(pointer), pin);
  fault.mode = 'interrupt';
  const ask = await rejected('ask', 'Proceed?', '--task', id, '--actor', 'lead', '--next', 'Wait');
  assert.partialDeepStrictEqual(ask, { delivery: 'unconfirmed', queued: false });
  const raw = { v: 1, type: 'progress', task_id: id, event_id: 'raw', actor: 'lead', base_version: 3,
    text: 'Raw update', next: 'Check receipt' };
  const { payload } = await mcp('report_event', raw, true);
  assert.partialDeepStrictEqual(payload.error, { delivery: 'unconfirmed', queued: false, retryable: true,
    task_id: id, event_id: raw.event_id, base_version: 3 });
  const finish = await rejected('finish', 'Complete', '--task', id, '--actor', 'lead', '--evidence', 'Verified');
  assert.partialDeepStrictEqual(finish, { delivery: 'unconfirmed', queued: false });
  fault.mode = 'none';
  const question = JSON.parse(await cli('ask', 'Proceed?', '--task', id, '--actor', 'lead', '--next', 'Wait'));
  fault.mode = 'interrupt';
  const answer = await rejected('answer', 'Confirmed', '--task', id, '--actor', 'lead', '--ref', question.event_id,
    '--next', 'Proceed');
  assert.partialDeepStrictEqual(answer, { delivery: 'unconfirmed', queued: false });
  assert.deepEqual(entries(), []);
  await history(id, ['dispatch', 'first', 'lost', question.event_id]);
}

async function fixedVersion(t: TestContext) {
  const { start, cli, progress, attempts, fault, rejected, entries, outbox, flush, history } = await fixture(t);
  const task = 'fixed-version';
  await start(task);
  await cli(...progress(task, 'peer', '--subagent', 'peer'));
  // The authenticated snapshot is at version 2. Even independent drift
  // must not cause an explicitly versioned report to be rebased.
  attempts.length = 0;
  fault.mode = 'interrupt';
  const error = await rejected('progress', 'Measured latency', '--task', task, '--actor', 'lead',
    '--parent', 'dispatch', '--next', 'Compare', '--base-version', '1', '--subtopic', 'Review');
  fault.mode = 'none';
  assert.partialDeepStrictEqual(error, { delivery: 'unconfirmed', queued: true, base_version: 1 });
  assert.match(error.event_id, /^e02-[0-9a-f]{10}$/);
  const event = { v: 1, type: 'progress', task_id: task, actor: 'lead', event_id: error.event_id,
    text: 'Measured latency', parent_id: 'dispatch', next: 'Compare', base_version: 1, subtopic: 'Review' };
  assert.deepEqual(attempts.map(body => JSON.parse(body)), Array(3).fill(event));
  assert.equal(entries().length, 1);
  assert.partialDeepStrictEqual(JSON.parse(read(join(outbox, entries()[0]))), { automatic: false, event });
  assert.deepEqual(JSON.parse(await flush()).reasons, ['VERSION_CONFLICT']);
  assert.deepEqual(attempts.map(body => JSON.parse(body)), Array(4).fill(event));
  await history(task, ['dispatch', 'peer']);
}

async function restartAndDrift(t: TestContext) {
  const { mcp, start, fault, entries, restart, backend, history, doctor, flush, queue, attempts, revisions, outbox, run } =
    await fixture(t);
  const task_id = 'restart';
  await start(task_id);
  fault.mode = 'interrupt';
  const update = { task_id, actor: 'db', type: 'method', text: 'Batch reads', next: 'Time', parent_id: 'dispatch',
    event_id: 'batch' };
  const { payload } = await mcp('report_update', update, true);
  assert.partialDeepStrictEqual(payload.error, { delivery: 'unconfirmed', queued: true, retryable: true,
    task_id, event_id: 'batch', base_version: 1 });
  fault.mode = 'none';
  await restart(async () => { assert.equal(entries().length, 1); });
  await flush();
  const state = await history(task_id, ['dispatch', 'batch']);
  assert.partialDeepStrictEqual(state.last_event, update);
  recovery.daemon_restart = entries().length === 0;
  for (const id of ['auto', 'locked', 'trunk', 'terminal', 'collision']) {
    await start(id);
    const original = await queue(id, 'pending', ...(id === 'locked' ? ['--base-version', '1'] : []));
    const peer = { v: 1, task_id: id, actor: 'peer', event_id: id === 'collision' ? 'pending' : 'other',
      base_version: 1, text: 'Peer observation', parent_id: 'dispatch' };
    await backend.report(id === 'terminal' ? { ...peer, type: 'finish', result: 'cancelled' }
      : { ...peer, type: 'progress', next: 'Review', ...(['auto', 'locked'].includes(id) && { subagent: 'peer' }) });
    const before = attempts.length;
    const replay = () => attempts.slice(before).map(body => JSON.parse(body)).filter(e => e.task_id === id);
    if (id === 'auto') {
      const { created_ms } = JSON.parse(read(join(outbox, entries()[0])));
      const updated = { ...original, base_version: 2 };
      fault.mode = 'interrupt-rebase';
      await run('flush', '--json');
      assert.deepEqual(revisions, Array(3).fill({ created_ms, event: updated }));
      assert.deepEqual(replay(), [original, updated, updated, updated]);
      fault.mode = 'none';
      await flush();
      assert.deepEqual(replay(), [original, updated, updated, updated, updated]);
      await history(id, ['dispatch', 'other', 'pending']);
      recovery.guarded_rebase = entries().length === 0;
    } else {
      await run('flush', '--json');
      defects.bad_replays += replay().filter(event => !isDeepStrictEqual(event, original)).length;
      const task = await history(id, ['dispatch', peer.event_id]);
      assert.equal(task.last_event.text, peer.text);
      assert.equal(task.status, id === 'terminal' ? 'cancelled' : 'running');
      assert.equal((await doctor()).delivery.state, 'blocked');
    }
  }
  assert.equal((await doctor()).delivery.blocked_count, 4);

  // A main phase change invalidates the replay precondition even for a
  // branch. The old report must not be silently attached to the new phase.
  await start('phase');
  await queue('phase', 'old', '--subagent', 'search');
  await backend.report({ v: 1, type: 'progress', task_id: 'phase', event_id: 'phase-change',
    actor: 'lead', base_version: 1, text: 'Next phase', subtopic: 'Review', next: 'Compare' });
  attempts.length = 0;
  assert.ok(JSON.parse(await flush()).reasons.includes('DESTINATION_CHANGED'));
  assert.deepEqual(attempts, []);
  assert.equal((await history('phase', ['dispatch', 'phase-change'])).subtopic, 'Review');
}

async function branches(t: TestContext) {
  const { backend, cli, fault, start, progress, holdSnapshots, history } = await fixture(t);
  const task = 'waiting';
  const branches = ['database', 'search', 'storage'];
  await start(task);
  await cli('ask', 'Proceed?', '--actor', 'lead', '--task', task, '--next', 'Wait', '--event-id', 'question');
  const before = await backend.get(task);
  const release = holdSnapshots(branches.length);
  try {
    await Promise.all(branches.map(name => cli(...progress(task, name, '--subagent', name, '--subtopic', name))));
  } finally {
    release();
  }
  assert.ok(fault.conflicts >= 2);
  const state = await backend.get(task);
  for (const key of ['actor', 'status', 'next', 'subtopic', 'pending_ask'] as const) {
    defects.unauthorized_transitions += Number(!isDeepStrictEqual(before[key], state[key]));
  }
  const ids = state.events.slice(2).map(e => e.event_id);
  await history(task, ['dispatch', 'question', ...ids]);
  for (const event of state.events.slice(2)) {
    assert.partialDeepStrictEqual(event, { parent_id: 'dispatch', subagent: event.event_id });
  }
  recovery.parallel = state.status === 'waiting' && isDeepStrictEqual(ids.sort(), branches.toSorted());
}

async function ordering(t: TestContext) {
  const { start, queue, attempts, entries, rejected, cli, progress, fault, history, backend, doctor,
    workspace, outbox, run } = await fixture(t);
  const id = 'ordered';
  await start(id);
  const first = await queue(id, 'earlier');
  attempts.length = 0;
  const config = join(workspace, '.sitrepd/config.json');
  const original = read(config);
  const selected = JSON.parse(original);
  const path = join(outbox, entries()[0]);
  const saved = read(path);
  try {
    for (const change of [{ enabled: false }, { port: backend.endpoint.port }]) {
      writeFileSync(config, JSON.stringify({ ...selected, ...change }));
      const refused = await run('flush', '--port', String(selected.port), '--json');
      assert.equal(refused.code, 1);
      assert.equal(read(path), saved);
      assert.deepEqual(attempts, []);
    }
  } finally {
    writeFileSync(config, original);
  }
  assert.partialDeepStrictEqual((await doctor()).delivery, { pending_count: 1, blocked_count: 0 });
  fault.mode = 'interrupt';
  const blocked = await rejected('finish', 'Complete', '--task', id, '--actor', 'lead', '--evidence', 'Checked');
  assert.equal(blocked.code, 'PENDING_DELIVERY');
  assert.deepEqual(attempts.map(body => JSON.parse(body)), [first, first, first]);
  fault.mode = 'none';
  attempts.length = 0;
  await cli(...progress(id, 'later'));
  assert.deepEqual(attempts.map(body => JSON.parse(body).event_id), ['earlier', 'later']);
  assert.deepEqual(entries(), []);
  await history(id, ['dispatch', 'earlier', 'later']);

  // Simulate a peer submitting a real question before recovery. The main
  // predecessor must stay pending, without monopolizing independent branches.
  await queue(id, 'deferred');
  await backend.report({ v: 1, type: 'ask', task_id: id, event_id: 'question', actor: 'lead',
    base_version: 3, text: 'Proceed?', next: 'Wait' });
  await cli(...progress(id, 'parallel', '--subagent', 'search'));
  const state = await history(id, ['dispatch', 'earlier', 'later', 'question', 'parallel']);
  assert.equal(state.status, 'waiting');
  assert.equal(state.pending_ask?.event_id, 'question');
  assert.equal((await doctor()).delivery.pending_count, 1);
}

async function policyAndPurge(t: TestContext) {
  const { cli, mcp, run, fault, start, progress, rejected, queue, attempts, entries, workspace, doctor, history, restart,
    backend, flush } = await fixture(t);
  const config = join(workspace, '.sitrepd/config.json');
  await cli('enable', '--generic', '--project', 'Local', '--privacy', 'standard');
  await start('policy');
  const standard = read(config);
  const local = JSON.parse(standard);
  local.privacy.allow_detail = false;
  writeFileSync(config, JSON.stringify(local));
  fault.mode = 'interrupt';
  const refused = await rejected(...progress('policy', 'local', '--detail', 'Private measurement'));
  assert.equal(refused.queued, false);
  assert.deepEqual(entries(), []);
  fault.mode = 'none';
  writeFileSync(config, standard);
  for (const adapter of ['cli', 'mcp', 'lost']) {
    const task = 'retry-' + adapter;
    await start(task);
    const flags = ['--detail', 'Measurement'];
    const original = await queue(task, 'observed', ...flags);
    const retry = progress(task, 'observed', ...flags, '--base-version', '1');
    attempts.length = 0;
    writeFileSync(config, JSON.stringify(local));
    assert.deepEqual(JSON.parse(await flush()).reasons, ['PRIVACY_BLOCKED']);
    assert.equal((await rejected(...retry)).code, 'PENDING_DELIVERY');
    writeFileSync(config, standard);
    assert.deepEqual(JSON.parse(await flush()).reasons, ['PRIVACY_BLOCKED']);
    assert.equal((await rejected(...progress(task, 'observed', ...flags))).code, 'PENDING_DELIVERY');
    assert.equal((await rejected(...progress(task, 'observed', '--base-version', '1'))).code, 'PENDING_DELIVERY');
    assert.equal((await rejected(...progress(task, 'later'))).code, 'PENDING_DELIVERY');
    assert.deepEqual(attempts, []);
    if (adapter === 'cli') {
      await cli(...retry);
    } else if (adapter === 'lost') {
      fault.mode = 'all-receipts';
      assert.partialDeepStrictEqual(await rejected(...retry), { delivery: 'unconfirmed', queued: true });
      assert.deepEqual(attempts.map(body => JSON.parse(body)), Array(3).fill(original));
      fault.mode = 'none';
      assert.equal((await doctor()).delivery.blocked_count, 1);
      assert.equal(JSON.parse(await flush()).confirmed, 1);
    } else {
      const args = { ...original };
      delete args.v;
      await mcp('report_update', args);
    }
    assert.deepEqual(attempts.map(body => JSON.parse(body)), Array(adapter === 'lost' ? 3 : 1).fill(original));
    assert.deepEqual(entries(), []);
    await cli(...progress(task, 'later'));
    await history(task, ['dispatch', 'observed', 'later']);
  }
  await start('policy-recheck');
  await queue('policy-recheck', 'pending', '--detail', 'See /tmp/input');
  const other = join(backend.endpoint.dataDir, 'other');
  mkdirSync(other);
  attempts.length = 0;
  for (const configured of [false, true]) {
    if (configured) {
      assert.equal(JSON.parse(standard).enabled, true);
      mkdirSync(join(other, '.sitrepd'));
      writeFileSync(join(other, '.sitrepd/config.json'), standard);
    }
    assert.deepEqual(JSON.parse(await cli('flush', '--workspace', realpathSync(other), '--json')),
      { confirmed: 0, expired: 0, blocked: 0, pending: 0, reasons: [] });
    assert.deepEqual(attempts, []);
    assert.equal(entries().length, 1);
    assert.equal(JSON.parse(await cli('doctor', '--workspace', realpathSync(other), '--json')).reporting.delivery.state, 'clear');
  }
  await cli('enable', '--generic', '--privacy', 'strict');
  // Leave only the authenticated server policy stricter than before.
  writeFileSync(config, standard);
  attempts.length = 0;
  await run('flush', '--json');
  assert.deepEqual(attempts, []);
  assert.equal((await doctor()).delivery.blocked_count, 1);
  await history('policy-recheck', ['dispatch']);
  await restart(async () => {
    // The relay is still listening. Probe the stopped fixture directly.
    const args = ['purge-history', '--confirm', '--port', String(backend.endpoint.port),
      '--data-dir', realpathSync(backend.endpoint.dataDir)];
    assert.match(await cli(...args, '--dry-run'), /outbox/i);
    assert.equal(entries().length, 1);
    await cli(...args);
    assert.deepEqual(entries(), []);
  });
  await flush();
  assert.deepEqual(await backend.list(), []);
}

async function safeguards(t: TestContext) {
  const { fault, entries, screen, rejected, progress, queue, start, doctor, outbox, workspace, history, run, attempts } =
    await fixture(t);
  await start('safety');
  fault.mode = 'interrupt';
  const error = await rejected(...progress('safety', 'secret', '--detail', canary));
  assert.notEqual(error.queued, true);
  assert.deepEqual(entries(), []);
  assert.ok(!existsSync(join(workspace, '.sitrepd/outbox')));
  await queue('safety', 'safe');
  const path = join(outbox, entries()[0]);
  const original = read(path);
  screen(original);
  if (process.platform !== 'win32') {
    assert.equal(statSync(outbox).mode & 0o777, 0o700);
    for (const file of [path, join(outbox, 'guard')]) assert.equal(statSync(file).mode & 0o777, 0o600);
  }
  const alias = join(workspace, 'unsafe-link');
  linkSync(path, alias);
  assert.equal((await doctor()).delivery.state, 'unknown');
  assert.equal((await doctor('status')).delivery.state, 'unknown');
  attempts.length = 0;
  assert.equal((await run('flush', '--json')).code, 1);
  assert.deepEqual(attempts, []);
  assert.equal(read(alias), original);
  unlinkSync(alias);
  await history('safety', ['dispatch']);
}

test('a burst on one branch cannot overtake or multiply its pending predecessor', async t => {
  const { start, queue, attempts, entries, outbox, fault, rejected, cli, history } = await fixture(t);
  const task = 'dependent';
  await start(task);
  const first = await queue(task, 'audit', '--subagent', 'checks');
  const path = join(outbox, entries()[0]);
  const original = read(path);
  const next = (id: string, parent: string) => ['progress', 'Checked ' + id, '--task', task, '--event-id', id,
    '--actor', 'audit', '--subagent', 'checks', '--parent', parent, '--next', 'Compare', '--detail', 'Tests passed'];
  fault.mode = 'interrupt';
  attempts.length = 0;
  for (const [i, parent] of ['dispatch', 'audit', 'audit'].entries()) {
    const result = await rejected(...next('check-' + i, parent));
    assert.partialDeepStrictEqual(result, { code: 'PENDING_DELIVERY', queued: false });
    assert.equal(entries().length, 1);
    assert.equal(read(path), original);
  }
  assert.deepEqual(attempts.map(body => JSON.parse(body)), Array(9).fill(first));
  fault.mode = 'none';
  await cli(...next('check-1', 'audit'));
  assert.deepEqual(entries(), []);
  const state = await history(task, ['dispatch', 'audit', 'check-1']);
  assert.partialDeepStrictEqual(state.last_event, { parent_id: 'audit', subagent: 'checks' });
});

test('concurrent flush rebases independent branches once and reconciles a lost receipt without reposting', async t => {
  const { start, queue, fault, progress, rejected, entries, attempts, flush, history } = await fixture(t);
  const task = 'independent';
  await start(task);
  const a = await queue(task, 'one', '--subagent', 'one', '--detail', 'First observation');
  const b = await queue(task, 'two', '--subagent', 'two', '--files', 'a.md,b.md');
  fault.mode = 'all-receipts';
  assert.partialDeepStrictEqual(await rejected(...progress(task, 'saved', '--subagent', 'three')),
    { delivery: 'unconfirmed', queued: true });
  await history(task, ['dispatch', 'saved']);
  assert.equal(entries().length, 3);
  fault.mode = 'none';
  attempts.length = 0;
  const results = await Promise.all([flush(), flush()]);
  assert.deepEqual(results.map(r => JSON.parse(r).confirmed).sort(), [0, 3]);
  assert.deepEqual(attempts.map(body => JSON.parse(body)), [a, { ...a, base_version: 2 }, b, { ...b, base_version: 3 }]);
  assert.deepEqual(entries(), []);
  await history(task, ['dispatch', 'saved', 'one', 'two']);
});

// Copy a private, native envelope with unique order/IDs to avoid dozens of
// additional transport backoffs. The daemon still validates every live POST.
function copiesOf(outbox: string, template: { order: number; event: ReportEvent }, length: number) {
  return Array.from({ length }, (_, i) => {
    const path = join(outbox, (i + 1).toString(16).padStart(32, '0') + '.json');
    const entry = { ...template, order: template.order + i + 1,
      event: { ...template.event, event_id: 'queued-' + i, subagent: 'branch-' + i } };
    writeFileSync(path, JSON.stringify(entry), { flag: 'wx', mode: 0o600 });
    return path;
  });
}

test('MCP report_update surfaces byte saturation before 64 entries and leaves all records intact', async t => {
  const { start, queue, outbox, entries, mcp, fault, history } = await fixture(t);
  const task_id = 'bytes';
  const detail = '测'.repeat(4000);
  const files = Array.from({ length: 20 }, (_, i) => 'docs/' + i + '/' + 'section-'.repeat(22) + 'note.md');
  await start(task_id);
  await queue(task_id, 'original', '--subagent', 'original', '--detail', detail, '--files', files.join(','));
  const raw = read(join(outbox, entries()[0]));
  // Reserve 40 bytes per entry for replacement, plus room for two-digit orders and IDs.
  const count = Math.floor(1024 * 1024 / (bytes(raw) + 40 + 4));
  assert.ok(count > 60 && count < 64);
  copiesOf(outbox, JSON.parse(raw), count - 1);
  const snapshot = () => entries().map(file => read(join(outbox, file)));
  const full = snapshot();
  assert.equal(full.length, count);
  fault.mode = 'interrupt';
  const { payload } = await mcp('report_update', { task_id, actor: 'overflow', event_id: 'overflow',
    type: 'progress', subagent: 'overflow', parent_id: 'dispatch', text: 'Measured overflow', next: 'Compare',
    detail, files }, true);
  assert.partialDeepStrictEqual(payload.error, { code: 'DELIVERY_UNCONFIRMED', queued: false, queue_code: 'OUTBOX_FULL' });
  assert.deepEqual(snapshot(), full);
  await history(task_id, ['dispatch']);
});

async function capacity(t: TestContext) {
  const { mcp, fault, entries, rejected, progress, queue, start, doctor, outbox, history, run, attempts } = await fixture(t);
  await start('overflow');
  await start('capacity');
  await queue('capacity', 'survivor');
  const survivor = entries()[0];
  const template = JSON.parse(read(join(outbox, survivor)));
  const copies = copiesOf(outbox, template, 63);
  const snapshot = () => entries().map(file => read(join(outbox, file)));
  const full = snapshot();
  assert.equal(full.length, 64);
  assert.equal((await doctor()).delivery.pending_count, 64);
  fault.mode = 'interrupt';
  const error = await rejected(...progress('overflow', 'full'));
  const fields = { code: 'DELIVERY_UNCONFIRMED', queued: false, queue_code: 'OUTBOX_FULL' };
  assert.partialDeepStrictEqual(error, fields);
  const { payload } = await mcp('begin_task', { actor: 'lead', goal: 'Check capacity', next: 'Collect',
    intent: 'parallel', expect_task: 'capacity' }, true);
  assert.partialDeepStrictEqual(payload, { ...fields, error: fields });
  assert.deepEqual(snapshot(), full);
  fault.mode = 'none';
  for (const path of copies) {
    const entry = JSON.parse(read(path));
    entry.created_ms -= 86_400_001;
    writeFileSync(path, JSON.stringify(entry));
  }
  assert.partialDeepStrictEqual((await doctor()).delivery, { pending_count: 1, expired_count: 63 });
  assert.equal(entries().length, 64);
  attempts.length = 0;
  const outcomes = await Promise.all([run('flush', '--json'), run('flush', '--json')]);
  const summaries = outcomes.map(result => {
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  });
  assert.equal(summaries[0].expired + summaries[1].expired, 63);
  assert.equal(summaries[0].confirmed + summaries[1].confirmed, 1);
  assert.deepEqual(attempts.map(body => JSON.parse(body)), [template.event]);
  assert.deepEqual(entries(), []);
  await history('capacity', ['dispatch', 'survivor']);
  await history('overflow', ['dispatch']);
  await queue('overflow', 'full');
  assert.equal(entries().length, 1);
  assert.equal((await run('flush', '--json')).code, 0);
  assert.deepEqual(entries(), []);
  await history('overflow', ['dispatch', 'full']);
}

test('Step 8 reporting reliability with isolated authenticated fault injection', async t => {
  let coverage: Awaited<ReturnType<typeof checkpoints>> | undefined;
  await t.test('checkpoint manifest, intentional omission, compact handoff and Generic session switch',
    async t => { coverage = await checkpoints(t); });
  await t.test('injected server clock, lifecycle overhead and informational Stop', reminders);
  await t.test('pre-lookup failure, lost receipts, process exit and verification-only creation', receipts);
  await t.test('fixed version and phase with a generated event ID survive interrupted delivery', fixedVersion);
  await t.test('daemon restart, independent drift, locked, conflicting and terminal tasks', restartAndDrift);
  await t.test('waiting main with three independent concurrent branches', branches);
  await t.test('opportunistic ordering, finish gate and independent writes during a wait', ordering);
  await t.test('workspace isolation, local and server policy changes and offline purge', policyAndPurge);
  await t.test('secret and unsafe filesystem admission', safeguards);
  await t.test('capacity, expiry and concurrent flush', capacity);
  const rates = Object.values(recovery);
  const recovery_success_rate = rates.filter(Boolean).length / rates.length;
  t.diagnostic(JSON.stringify({ coverage, recovery, recovery_success_rate, defects, overhead,
    latency_ms: { cli_process: percentiles(latency.cli), mcp_call: percentiles(latency.mcp) } }));
  assert.equal(coverage?.overall, 1);
  assert.equal(recovery_success_rate, 1);
  for (const [name, count] of Object.entries(defects)) assert.equal(count, 0, name);
});
