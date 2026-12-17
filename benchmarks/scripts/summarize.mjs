// Summarize one complete local campaign. Its name scopes all output files.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';

const name = process.argv[2] || 'local';
assert.match(name, /^[a-z0-9-]+$/);
const results = new URL('../results/current/', import.meta.url);
const measured = JSON.parse(readFileSync(new URL(name + '.json', results)));
const write = (file, text) => writeFileSync(new URL(name + '.' + file, results), text);
assert.equal(measured.runs.length, measured.rounds, 'Incomplete campaign');
assert.equal(new Set(measured.runs.map(run => run.build)).size, 1, 'Build changed during measurement');
for (const [i, run] of measured.runs.entries()) {
  assert.equal(run.round, i + 1);
  assert.match(run.build, /^[a-f0-9]{12}$/);
  assert.deepEqual(run.history.map(h => h.n), measured.counts);
  assert.ok(measured.smoke || run.process, 'Full runs require process sampling');
}
const sum = xs => xs.reduce((a,b) => a+b,0);
const round = n => Number(n.toFixed(4));
function distribution(samples) {
  const sorted = [...samples].sort((a,b)=>a-b);
  assert.ok(sorted.length && sorted.every(Number.isFinite));
  const pct = p => round(sorted[Math.ceil(sorted.length*p/100)-1]);
  return { n:samples.length, min:round(sorted[0]), p50:pct(50), p95:pct(95),
    p99:pct(99), max:round(sorted.at(-1)) };
}
function latency(runs, get) {
  const series = runs.map(get);
  return { ...distribution(series.flat()), per_round_p50:series.map(xs=>distribution(xs).p50) };
}
const mib = 1024**2;
function summarize(data) {
  const { runs } = data;
  const metric = f=>distribution(runs.map(f));
  const samples = f=>latency(runs,f);
  const cli = name=>samples(r=>r.commands[name].times);
  const calls = name=>samples(r=>r.mcp[name].flatMap(x=>x.times));
  const rate = name=>metric(r=>1000 * sum(r.mcp[name].map(x=>x.times.length)) / sum(r.mcp[name].map(x=>x.elapsed)));
  const process = data.smoke ? null : {
    idleMiB:metric(r=>r.process.idle.rss_bytes/mib),
    loadMiB:metric(r=>r.process.load.rss_bytes/mib),
    peakMiB:metric(r=>r.process.peak_bytes/mib),
    idleCpu:metric(r=>r.process.idle.cpu_pct),
    loadCpu:metric(r=>r.process.load.cpu_pct),
    totalSeconds:metric(r=>r.process.total_cpu_s),
  };
  const history = data.counts.map((n,i)=>({
    n, recovery:metric(r=>r.history[i].recovery),
    full:samples(r=>r.history[i].full.times), tail:samples(r=>r.history[i].tail.times),
    resume:samples(r=>r.history[i].resume.times),
  }));
  const batch = runs[0].batch.map(({count},i)=>({
    count, elapsed:metric(r=>r.batch[i].elapsed), rate:metric(r=>r.batch[i].rate),
    latency:samples(r=>r.batch[i].times),
  }));
  if(runs[0].batch.at(-1).process) {
    process.fixedCpu = metric(r=>r.batch.at(-1).process.cpu_pct);
    process.fixedSeconds = metric(r=>r.batch.at(-1).process.cpu_s);
    process.fixedMiB = metric(r=>r.batch.at(-1).process.rss_bytes/mib);
  }
  const writes = runs[0].writes.map(({clients,same,long},i)=>{
    const rows=runs.map(r=>r.writes[i]);
    for(const row of rows) {
      assert.deepEqual([row.clients,row.same,row.long],[clients,same,long]);
      assert.equal(row.retries,row.conflicts);
      assert.equal(row.success+row.retries,row.attempts);
      assert.equal(row.times.length,row.success);
    }
    const attempts=sum(rows.map(r=>r.attempts));
    const success=sum(rows.map(r=>r.success));
    const retries=sum(rows.map(r=>r.retries));
    return {clients, same, long, attempts, success, retries,
      conflictPct:round(100*retries/attempts), acceptedPct:round(100*success/attempts),
      rate:metric(r=>r.writes[i].rate), latency:samples(r=>r.writes[i].times)};
  });
  return { build:runs[0].build, version:runs[0].version, smoke:data.smoke, rounds:data.rounds,
    startup:metric(r=>r.startup), up:metric(r=>r.upMs),
    cli:samples(r=>Object.values(r.commands).flatMap(x=>x.times)),
    progress:cli('progress'), resume:cli('resume'), status:cli('status'),
    mcpInit:distribution(runs.flatMap(r=>r.mcp.init)), mcpGet:calls('calls'), mcpWrite:calls('reports'),
    mcpGetRate:rate('calls'), mcpWriteRate:rate('reports'), process, history, batch,
    queries:samples(r=>r.queries.times), queryRate:metric(r=>r.queries.rate),
    writeRate:metric(r=>r.batch.at(-1).rate), writes };
}
const summary = summarize(measured);
write('summary.json', JSON.stringify(summary, null, 2) + '\n');

const fixed = n => n.toFixed(n < 10 ? 3 : 1);
const range = d => fixed(d.p50)+' ('+fixed(d.min)+'–'+fixed(d.max)+')';
const triple = d => [d.p50,d.p95,d.p99].map(fixed).join(' / ');
const lines = [
  '# Sitrepd · ' + (summary.smoke ? 'Smoke check (no process sampling)' : 'Local benchmark'), '',
  'Build ' + summary.build + ' · ' + summary.rounds + ' round(s).',
  'Latency values are nearest-rank P50 / P95 / P99 in milliseconds across all samples. ' +
    'Rates and resources show per-round medians with observed ranges. Small samples are descriptive only.',
  '', '## Interactive operations', '',
  '| Operation | Samples | Latency (ms) |', '|---|---:|---:|',
];
for (const key of ['startup','up','cli','progress','resume','status','mcpInit','mcpGet','mcpWrite','queries']) {
  const metric = summary[key];
  lines.push(['', key, metric.n, triple(metric), ''].join('|'));
  console.log(key, triple(metric), 'ms');
}

lines.push('', '## Sustained throughput', '', '| Operation | Operations/s |', '|---|---:|');
for (const key of ['mcpGetRate','mcpWriteRate','queryRate','writeRate']) {
  lines.push(['', key, range(summary[key]), ''].join('|'));
}
if (summary.process) {
  lines.push('', '## Daemon resources', '', '| Metric | Median (range) |', '|---|---:|');
  for (const [key, metric] of Object.entries(summary.process)) {
    lines.push(['', key + (key.endsWith('Cpu') ? ' (%)' : ''), range(metric), ''].join('|'));
  }
}

lines.push('', '## History reads and compact resume', '',
  '| Rows | Workload | Samples | Latency (ms) |', '|---:|---|---:|---:|');
for (const row of summary.history) {
  for (const key of ['recovery','full','tail','resume']) {
    lines.push(['', row.n, key, row[key].n, triple(row[key]), ''].join('|'));
  }
}
lines.push('', '## Sequential durable commits', '',
  '| Events per round | Samples | Elapsed (ms) | Events/s | Latency (ms) |',
  '|---:|---:|---:|---:|---:|');
for (const b of summary.batch) {
  lines.push(['', b.count, b.latency.n, range(b.elapsed), range(b.rate), triple(b.latency), ''].join('|'));
}
lines.push('', '## Concurrent commits', '',
  'Duration includes rebasing. Logical writes all completed and were read back. ' +
    'Accepted and conflict rates use HTTP attempts as the denominator. Each conflict caused exactly one retry.', '',
  '| Clients | Tasks | Detail | Committed | Attempts | Accepted % | Conflicts % | Retries | Effective events/s | Latency (ms) |',
  '|---:|---|---|---:|---:|---:|---:|---:|---:|---:|');
for (const x of summary.writes) {
  lines.push(['', x.clients, x.same ? 'shared' : 'independent', x.long ? 'long' : 'none', x.success, x.attempts,
    x.acceptedPct.toFixed(2), x.conflictPct.toFixed(2), x.retries, range(x.rate), triple(x.latency), ''].join('|'));
}
lines.push('', '![Concurrent commits](' + name + '.concurrency.svg)');
write('details.md', lines.join('\n') + '\n');

// Both panels share the same y-axis. Each marker includes conflict retries.
const clients = [...new Set(summary.writes.map(x => x.clients))];
const maxRate = Math.ceil(Math.max(...summary.writes.map(x => x.rate.p50)) / 100) * 100;
const y = n => 235 - 170*n/maxRate;
const x = i => 55 + i*250/(clients.length-1);
const panels = [false,true].map((same,index) => {
  const grid = Array.from({length:4},(_,i) => {
    const value = i*maxRate/3;
    return `<path d="M48 ${y(value)}H312" stroke="#d8dde5"/><text x="40" y="${y(value)+5}" text-anchor="end">${Math.round(value)}</text>`;
  }).join('');
  const labels = clients.map((n,i) => `<text x="${x(i)}" y="256">${n}</text>`).join('');
  const series = [false,true].map(long => {
    const rates = clients.map(n => summary.writes.find(r => r.clients===n && r.same===same && r.long===long).rate.p50);
    const color = long ? '#b94718' : '#2458a6';
    return `<polyline fill="none" stroke="${color}" stroke-width="2.5" points="${rates.map((n,i)=>[x(i),y(n)].join(',')).join(' ')}"/>` +
      rates.map((n,i) => `<circle cx="${x(i)}" cy="${y(n)}" r="4" fill="${color}"/>`).join('');
  }).join('');
  return `<g transform="translate(${18+360*index} 0)" text-anchor="middle">
<text x="180" y="50" font-weight="bold">${same?'One shared task':'Independent tasks'}</text>
${grid}${labels}${series}<text x="180" y="278">Clients</text></g>`;
});
write('concurrency.svg',`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 740 295" font-family="system-ui,sans-serif" font-size="14" fill="#172238">
<title>Effective commits per second with independent or shared tasks</title>
<rect width="100%" height="100%" fill="#fafbfc"/>
<text x="24" y="24" font-size="17" font-weight="bold">Sitrepd · effective commits/s${summary.smoke?' · smoke check':''}</text>
<circle cx="513" cy="19" r="5" fill="#2458a6"/><text x="524" y="24">Short report</text>
<circle cx="632" cy="19" r="5" fill="#b94718"/><text x="643" y="24">Long detail</text>
${panels.join('\n')}</svg>\n`);
