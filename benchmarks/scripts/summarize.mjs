// Recompute all reported statistics from the checked-in measured samples.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';

const read = name => JSON.parse(readFileSync(new URL('../results/'+name+'.json', import.meta.url)));
const write = (file, text) => writeFileSync(new URL('../results/'+file, import.meta.url), text);
const baseline = read('baseline');
const measured = read(process.argv[2] || 'optimized');
for (const data of [baseline,measured]) {
  assert.equal(data.smoke,false,'Use a full campaign for publication');
  assert.equal(data.runs.length,data.rounds*2,'Incomplete paired campaign');
  for (let i=1;i<=data.rounds;i++) {
    const kinds=data.runs.filter(r=>r.round===i).map(r=>r.kind);
    assert.deepEqual(kinds,i%2?['ts','rust']:['rust','ts']);
  }
}
for (const kind of ['ts','rust']) {
  assert.equal(new Set(measured.runs.filter(r=>r.kind===kind).map(r=>r.build)).size,1,
    'Build changed during measurement');
}
const sum = xs => xs.reduce((a,b) => a+b,0);
const round = n => Number(n.toFixed(4));
function pct(values, p = 50) {
  const sorted = [...values].sort((a,b)=>a-b);
  assert.ok(sorted.length && sorted.every(Number.isFinite));
  return sorted[Math.ceil(sorted.length*p/100)-1];
}
function distribution(samples) {
  return { n:samples.length, min:round(Math.min(...samples)),
    p50:round(pct(samples)), p95:round(pct(samples,95)),
    p99:round(pct(samples,99)), max:round(Math.max(...samples)) };
}
function latency(runs, get) {
  const series = runs.map(get);
  return { ...distribution(series.flat()), per_round_p50:series.map(xs=>pct(xs)) };
}
const mib = 1024**2;
function summarize(data, kind) {
  const runs = data.runs.filter(r=>r.kind===kind);
  assert.equal(runs.length,data.rounds);
  const metric = f=>distribution(runs.map(f));
  const samples = f=>latency(runs,f);
  const cli = name=>samples(r=>r.commands[name].times);
  const calls = name=>samples(r=>r.mcp[name].flatMap(x=>x.times));
  const rate = name=>metric(r=>1000 * sum(r.mcp[name].map(x=>x.times.length)) / sum(r.mcp[name].map(x=>x.elapsed)));
  const process = {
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
  return { builds:[...new Set(runs.map(r=>r.build))], startup:metric(r=>r.startup), up:metric(r=>r.upMs),
    cli:samples(r=>Object.values(r.commands).flatMap(x=>x.times)),
    progress:cli('progress'), resume:cli('resume'), status:cli('status'),
    mcpInit:distribution(runs.flatMap(r=>r.mcp.init)), mcpGet:calls('calls'), mcpWrite:calls('reports'),
    mcpGetRate:rate('calls'), mcpWriteRate:rate('reports'), process, history, batch,
    queries:samples(r=>r.queries.times), queryRate:metric(r=>r.queries.rate),
    writeRate:metric(r=>r.batch.at(-1).rate), writes };
}
const summary = {};
for (const [label,data] of Object.entries({baseline,measured})) {
  summary[label] = Object.fromEntries(['ts','rust'].map(k=>[k,summarize(data,k)]));
}
write('summary.json',JSON.stringify(summary,null,2)+'\n');
const {ts,rust} = summary.measured;
const rows = [
  ['Startup','ms',x=>x.startup], ['CLI P50','ms',x=>x.cli], ['CLI P95','ms',x=>x.cli,'p95'],
  ['Idle RSS','MiB',x=>x.process.idleMiB], ['Peak RSS','MiB',x=>x.process.peakMiB],
  ['Write','events/s',x=>x.writeRate], ['Read','queries/s',x=>x.queryRate],
  ['MCP read P50','ms',x=>x.mcpGet],
];
const body=rows.map(([label,unit,get,key='p50'],i)=>{
  const values = [get(ts)[key],get(rust)[key]];
  const max = Math.max(...values);
  const bars = values.map((n,j)=>{
    const width=430*n/max, y=10+j*21;
    const text=n.toLocaleString('en-US',{maximumFractionDigits:n<1?3:1});
    return '<rect x="210" y="'+y+'" width="'+width+'" height="14" rx="3" fill="'+(j?'#b94718':'#2458a6')+'"/>'+
      '<text x="'+(221+width)+'" y="'+(y+12)+'">'+text+'</text>';
  });
  return '<g transform="translate(0 '+(72+i*60)+')"><text x="24" y="20" font-weight="bold">'+label+'</text>'+
    '<text x="24" y="39" fill="#4b5563">'+unit+'</text>'+bars.join('')+'</g>';
});
write('comparison.svg','<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 760 562" font-family="system-ui,sans-serif" font-size="14" fill="#172238">'+
  '<title>Measured performance. Each row has its own scale.</title><rect width="100%" height="100%" fill="#fafbfc"/>'+
  '<text x="24" y="31" font-size="20" font-weight="bold">Sitrepd · Release comparison</text>'+
  '<text x="24" y="56">Independent scales per row</text>'+
  '<rect x="478" y="22" width="16" height="16" fill="#2458a6"/><text x="503" y="36">TypeScript</text>'+
  '<rect x="622" y="22" width="16" height="16" fill="#b94718"/><text x="647" y="36">Rust</text>'+
  body.join('\n')+'</svg>\n');
for(const [label,,get,key='p50'] of rows) console.log(label, get(ts)[key],get(rust)[key]);

const fixed = n => n.toFixed(n < 10 ? 3 : 1);
const range = d => fixed(d.p50)+' ('+fixed(d.min)+'–'+fixed(d.max)+')';
const triple = d => [d.p50,d.p95,d.p99].map(fixed).join(' / ');
const lines = ['# Per-workload measurements','',
  'Latencies use nearest-rank P50 / P95 / P99 in milliseconds across all samples. Rates use the median across rounds, with the observed range in parentheses. Each pair runs on identical synthetic histories. Small tails, particularly startup and full-history tests, are descriptive only.','',
  '## Interactive operations','',
  '| Operation | Samples per backend | TypeScript | Rust |',
  '|---|---:|---:|---:|'];
for(const key of ['startup','up','cli','progress','resume','status','mcpInit','mcpGet','mcpWrite','queries']){
  lines.push(['',key, ts[key].n, triple(ts[key]), triple(rust[key]),''].join('|'));
}
lines.push('','## History reads and compact resume','',
  '| Rows | Workload | Samples per backend | TypeScript | Rust |','|---:|---|---:|---:|---:|');
for(const [i,row] of ts.history.entries()){
  for(const k of ['recovery','full','tail','resume']){
    lines.push(['',row.n,k,row[k].n,triple(row[k]),triple(rust.history[i][k]),''].join('|'));
  }
}
lines.push('','## Sequential durable commits','',
  '| Events per round | Backend | Samples | Elapsed ms | Events/s | Latency ms |',
  '|---:|---|---:|---:|---:|---:|');
for(const [name,result] of [['TS',ts],['Rust',rust]]){
  for(const b of result.batch) lines.push(['',b.count,name,b.latency.n,range(b.elapsed),range(b.rate),triple(b.latency),''].join('|'));
}
lines.push('','## Concurrent commits','',
  'Duration includes rebasing. Attempts include retries. Logical writes all completed and were read back. Accepted and conflict rates use HTTP attempts as the denominator. Each conflict caused exactly one retry.','',
  '| Clients | Tasks | Detail | Backend | Committed | Attempts | Accepted % | Conflicts % | Retries | Effective events/s | Latency ms |',
  '|---:|---|---|---|---:|---:|---:|---:|---:|---:|---:|');
for(const i of ts.writes.keys()){
  for(const [name,result] of [['TS',ts],['Rust',rust]]){
    const x = result.writes[i];
    lines.push(['',x.clients,x.same?'shared':'independent',x.long?'long':'none',name,x.success,x.attempts,
      x.acceptedPct.toFixed(2),x.conflictPct.toFixed(2),x.retries,range(x.rate),triple(x.latency),''].join('|'));
  }
}
write('details.md',lines.join('\n')+'\n');

// All panels share one vertical scale. Each marker shows the median rate
// across trials, including time spent processing conflicts and retries.
const clients = [...new Set(ts.writes.map(x=>x.clients))];
const maxRate = Math.ceil(Math.max(...[ts,rust].flatMap(s=>s.writes.map(x=>x.rate.p50)))/100)*100;
const y = n => 235-170*n/maxRate;
const x = i => 55+i*250/(clients.length-1);
const panels = [false,true].map((same,index)=>{
  const grid = Array.from({length:4},(_,i)=>{
    const value = i*maxRate/3;
    return `<path d="M48 ${y(value)}H312" stroke="#d8dde5"/><text x="40" y="${y(value)+5}" text-anchor="end">${Math.round(value)}</text>`;
  }).join('');
  const labels = clients.map((n,i)=>`<text x="${x(i)}" y="256">${n}</text>`).join('');
  const series = [ts,rust].map((s,j)=>{
    const rates = clients.map(n=>s.writes.find(r=>r.clients===n && r.same===same && !r.long).rate.p50);
    const color = j?'#b94718':'#2458a6';
    return `<polyline fill="none" stroke="${color}" stroke-width="2.5" points="${rates.map((n,i)=>[x(i),y(n)].join(',')).join(' ')}"/>` +
      rates.map((n,i)=>`<circle cx="${x(i)}" cy="${y(n)}" r="4" fill="${color}"/>`).join('');
  }).join('');
  return `<g transform="translate(${18+360*index} 0)" text-anchor="middle">
<text x="180" y="50" font-weight="bold">${same?'One shared task':'Independent tasks'}</text>
${grid}${labels}${series}<text x="180" y="278">Clients</text></g>`;
});
write('concurrency.svg',`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 740 295" font-family="system-ui,sans-serif" font-size="14" fill="#172238">
<title>Short commits per second with independent or shared tasks</title>
<rect width="100%" height="100%" fill="#fafbfc"/>
<text x="24" y="24" font-size="17" font-weight="bold">Short reports · effective commits/s</text>
<circle cx="536" cy="19" r="5" fill="#2458a6"/><text x="547" y="24">TypeScript</text>
<circle cx="650" cy="19" r="5" fill="#b94718"/><text x="661" y="24">Rust</text>
${panels.join('\n')}</svg>\n`);
