import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { Agent, request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const bin = join(root, 'rust/target/release/sitrepd' + (process.platform === 'win32' ? '.exe' : ''));
const run = promisify(execFile);
export const now = () => performance.now();

async function portNumber() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await promisify(probe.close.bind(probe))();
  assert.notEqual(port, 4317);
  return port;
}

async function monitor(pid) {
  const child = spawn(process.env.PYTHON || 'python', [join(root, 'benchmarks/scripts/sample.py'), String(pid)],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  const reader = createInterface({ input: child.stdout });
  const points = [];
  reader.on('line', line => points.push(JSON.parse(line)));
  await Promise.race([once(reader, 'line'), once(child, 'exit').then(() => {
    if (!points.length) throw new Error('Install python and psutil for process metrics');
  })]);
  function phase(from) {
    const [begin, cpu] = points[from];
    const [end, total] = points.at(-1);
    const samples = points.slice(from).map(x => x[2]);
    return { samples: samples.length, seconds: end - begin, cpu_s: total - cpu,
      cpu_pct: (total - cpu) * 100 / (end - begin), rss_bytes: samples.reduce((a,b) => a+b,0) / samples.length };
  }
  await sleep(1050);
  const idle = phase(0);
  const start = points.length - 1;
  return {
    mark: () => points.length - 1,
    phase,
    async finish() {
      await sleep(50);
      child.kill();
      return { idle, load: phase(start), peak_bytes: Math.max(...points.map(x => Math.max(x[2],x[3]))),
        total_cpu_s: points.at(-1)[1] };
    },
    close: () => child.kill(),
  };
}

export async function trial(source, work, sample) {
  assert.ok(existsSync(bin), 'Run npm run build:rust first');
  const port = await portNumber();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sitrepd-bench-')));
  const endpoint = ['--port', String(port), '--data-dir', dir];
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    HOME: dir, USERPROFILE: dir, TMP: dir, TEMP: dir, TMPDIR: dir, SSH_TTY: 'bench' };
  const cli = async (...argv) => (await run(bin, [...argv,...endpoint],
    { cwd: dir, env, windowsHide: true, timeout: 20000, maxBuffer: 16*1024*1024 })).stdout;
  const credential = scope => readFileSync(join(dir, scope + '.token'), 'utf8').trim();
  let read, report;
  const pool = new Agent({ keepAlive: true, maxSockets: 32 });
  function http(path, data, deadline = 30000) {
    const body = data && Buffer.from(JSON.stringify(data));
    return new Promise((resolve, reject) => {
      const req = request({ hostname:'127.0.0.1', port, path, method:body?'POST':'GET', agent:pool,
        headers:body ? { 'Content-Type':'application/json', Authorization:'Bearer '+report, 'Content-Length':body.length }
          : { Authorization:'Bearer '+read },
        timeout:deadline, ...(deadline===25 && {signal:AbortSignal.timeout(deadline)}) }, res => {
        const chunks=[];
        res.on('data', chunk=>chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          try { resolve({ status:res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString()) }); }
          catch (e) { reject(e); }
        });
      });
      req.on('timeout',()=>req.destroy(new Error('timeout')));
      req.on('error', reject);
      req.end(body);
    });
  }
  async function get(id, after) {
    const { status,data } = await http('/api/tasks/'+id+(after===undefined?'':'?after_seq='+after));
    assert.equal(status,200);
    assert.equal(data.task_id,id);
    return data;
  }
  const post = event => http('/api/events',event);
  async function connect() {
    const c = new Client({ name:'bench',version:'1' });
    await c.connect(new StdioClientTransport({command:bin, args:['mcp',...endpoint], env, cwd:dir, stderr:'inherit'}));
    return c;
  }
  let sampler;
  try {
    copyFileSync(source, join(dir,'sitrepd.sqlite'));
    const begin = now();
    const up = cli('up','--no-open');
    // Even the first refusal can block for seconds on Windows. Bound each
    // observation, leaving the real up process and its health policy untouched.
    const ready = async () => {
      while (now()-begin < 18000) {
        if (!read && existsSync(join(dir, 'read.token'))) read=credential('read');
        const result = read && await http('/api/health/full',null,25).catch(()=>null);
        if (result?.data?.ok && result.data.data_dir===dir) return [now()-begin,result.data];
        await sleep(5);
      }
      throw new Error('Health not ready');
    };
    const [probe, launch] = await Promise.allSettled([ready(),up.then(()=>now()-begin)]);
    if (launch.status==='rejected') throw launch.reason;
    if (probe.status==='rejected') throw probe.reason;
    const [startup, health] = probe.value;
    const upMs=launch.value;
    report=credential('report');
    if (sample) sampler=await monitor(health.pid);
    const metrics=await work({get,post,cli,connect,sampler});
    return { version:health.version, build:health.build, startup, upMs, ...metrics,
      process:sampler ? await sampler.finish() : null };
  } finally {
    sampler?.close();
    pool.destroy();
    // Never signal an unverified PID. A failed down retains the sandbox.
    if (existsSync(join(dir,'daemon.json'))) await cli('down');
    rmSync(dir,{recursive:true,force:true,maxRetries:5});
  }
}
