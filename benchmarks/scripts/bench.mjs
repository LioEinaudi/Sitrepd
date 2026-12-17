import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, cpus, platform, release, totalmem } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { trial, now } from './driver.mjs';
import { clients, sizes, seed, event, legacy } from './fixtures.mjs';

const { values } = parseArgs({ options: {
  rounds:{type:'string',default:'3'}, out:{type:'string'}, smoke:{type:'boolean'},
  max:{type:'string',default:'100000'},
}});
const smoke = !!values.smoke;
const rounds = smoke ? 1 : Number(values.rounds);
const counts = smoke ? [100] : sizes.filter(n=>n<=Number(values.max));
assert.ok(counts.length && Number.isSafeInteger(rounds) && rounds>0);
const out = values.out || (smoke?'smoke':'local');
assert.match(out,/^[a-z0-9-]+$/);
assert.notEqual(out, 'build', 'build.json is reserved for build.mjs');
const results = new URL('../results/current/', import.meta.url);
mkdirSync(results, { recursive:true });
const ms = x => Number(x.toFixed(4));
const timed = async fn => {
  const t=now();
  await fn();
  return ms(now()-t);
};
async function series(n, fn, warm=1) {
  for (let i=0;i<warm;i++) await fn(i);
  const times=[];
  const elapsed=await timed(async()=>{
    for(let i=0;i<n;i++) times.push(await timed(()=>fn(i+warm)));
  });
  return { times, elapsed, rate:1000*n/elapsed };
}

async function matrix({get,post}, n, same, long) {
  const prefix = (same?'shared':'split')+'-'+n+(long?'-long':'-short');
  const id = i=>prefix+'-'+(same?0:i);
  const tasks=[...new Set(Array.from({length:n},(_,i)=>id(i)))];
  const per = Math.ceil((smoke?8:same?128:320)/n);
  const success = n*per;
  const times=[];
  let conflicts=0, attempts=0, retries=0;
  const expected=new Map();
  for(const task of tasks) {
    assert.equal((await post(event(task,0,'open'))).status,200);
  }
  const elapsed = await timed(()=>Promise.all(Array.from({length:n},async (_,i)=>{
    let version=1;
    for(let k=0;k<per;k++){
      const agent='a'+i;
      const e={...event(id(i),version,agent+'-'+k,agent,long),subagent:agent};
      const start=now();
      for(let retry=0;;retry++){
        attempts++;
        const {status,data}=await post(e);
        if(status===409 && data.error.code==='VERSION_CONFLICT'){
          conflicts++;
          assert.ok(same && retry<success);
          retries++;
          e.base_version=data.error.version;
          continue;
        }
        assert.equal(status,200);
        assert.equal(data.duplicate,false);
        assert.equal(data.event_id,e.event_id);
        assert.equal(data.task_id,e.task_id);
        assert.equal(data.seq,e.base_version+1);
        assert.equal(data.version,data.seq);
        times.push(ms(now()-start));
        version=data.version;
        expected.set(e.event_id,e);
        break;
      }
    }
  })));
  // Verify all committed payloads, including the final rebase. Each ID
  // belongs to exactly one client even when actors share a task.
  assert.equal(expected.size,success);
  for (const task of tasks) {
    const state=await get(task);
    assert.equal(state.version,1+(same?success:per));
    assert.equal(state.events.length,state.version);
    assert.equal(state.actor,'lead');
    for(const [i,{seq,received_at,...e}] of state.events.slice(1).entries()){
      assert.equal(seq,i+2);
      assert.equal(e.task_id,task);
      assert.deepEqual(e,expected.get(e.event_id));
      assert.ok(expected.delete(e.event_id));
    }
  }
  assert.equal(expected.size,0);
  return {clients:n,same,long,success,attempts,retries,conflicts,elapsed,rate:1000*success/elapsed,times};
}

async function run(api) {
  const {get,post,cli,connect}=api;
  const history=[];
  for(const n of counts) {
    const id='history-'+n;
    const recovery=await timed(async()=>{
      const state=await get(id,n);
      assert.equal(state.version,n);
      assert.equal(state.events.length,0);
      assert.equal(state.stage_count,1);
      assert.equal(state.subtopic,'Review');
    });
    // The offline fixture must remain exactly replayable by the live writer.
    const retry = event(id, n-1, 'e'+(seed+n-1));
    assert.deepEqual(await post(retry), { status:200, data:{
      task_id:id, event_id:retry.event_id, seq:n, version:n, duplicate:true,
    } });
    const read=async after=>{
      const s=await get(id,after);
      assert.equal(s.events.length,n-(after||0));
      assert.equal(s.events.at(-1).event_id,'e'+(seed+n-1));
      assert.equal(s.events[0].seq,(after||0)+1);
    };
    const full=await series(smoke?2:n>=100000?3:n>=10000?10:25,()=>read());
    const tail=await series(smoke?5:100,()=>read(n-10),5);
    const resume=await series(smoke?1:n>=100000?2:3,async()=>{
      const brief=JSON.parse(await cli('resume',id,'--compact','--json'));
      assert.equal(brief.version,n);
      assert.equal(brief.recent.at(-1).seq,n);
    });
    history.push({n,recovery,full,tail,resume});
  }

  const commands={};
  assert.equal((await post(event('cli',0,'open'))).status,200);
  for(const name of ['progress','status','resume']) {
    commands[name]=await series(smoke?1:10,async i=>{
      if(name==='progress'){
        const ack=JSON.parse(await cli(name,'step','--task','cli','--next','verify','--actor','lead'));
        assert.equal(ack.seq,i+2);
      } else if(name==='status') assert.match(await cli(name),/在线/);
      else assert.equal(JSON.parse(await cli(name,'cli','--compact','--json')).task_id,'cli');
    },2);
  }

  const init=[], calls=[], reports=[];
  for(let i=0;i<(smoke?1:5);i++){
    const begin=now();
    const c=await connect();
    init.push(ms(now()-begin));
    try {
      const invoke=async()=>{
        const result=await c.callTool({name:'get_task',arguments:{task_id:'history-100',after_seq:99}});
        assert.equal(result.isError,false);
        assert.equal(result.structuredContent.events[0].seq,100);
      };
      calls.push(await series(smoke?3:80,invoke,10));
      reports.push(await series(smoke?3:40,async k=>{
        const e=event('mcp-'+i,k,'m'+k);
        const result=await c.callTool({name:'report_event',arguments:e});
        assert.equal(result.isError,false);
        assert.deepEqual(result.structuredContent,{task_id:e.task_id,event_id:e.event_id,seq:k+1,version:k+1,duplicate:false});
      },5));
    } finally { await c.close(); }
  }

  // Warm the write path, then measure one transaction per event, including
  // the acknowledgement. No direct writes into an active database.
  const batch=[];
  for (const count of (smoke?[8,10]:[200,100,1000,10000])) {
    const id='batch-'+count;
    const start=api.sampler?.mark();
    const result=await series(count,async i=>{
      const {status,data}=await post(event(id,i,'e'+i));
      assert.equal(status,200);
      assert.equal(data.seq,i+1);
      assert.equal(data.duplicate,false);
    },0);
    if (count===10000) result.process=api.sampler.phase(start);
    const final=await get(id);
    assert.equal(final.events.length,count);
    for (const [i,e] of final.events.entries()){
      assert.equal(e.seq,i+1);
      assert.equal(e.task_id,id);
      assert.equal(e.event_id,'e'+i);
    }
    if(count!==200) batch.push({count,...result});
  }
  const queries = await series(smoke?10:800,async()=>{
    const s=await get('history-100',99);
    assert.equal(s.events.length,1);
  },50);
  const writes=[];
  for(const n of smoke?[1,4]:clients) for(const same of [false,true]) for(const long of [false,true]){
    writes.push(await matrix(api,n,same,long));
  }
  return {history,commands,mcp:{init,calls,reports},batch,queries,writes};
}

const temp=mkdtempSync(join(tmpdir(),'sitrepd-fixtures-'));
try {
  const path=join(temp,'history.sqlite');
  const fixture=legacy(path,counts);
  const report={ seed,fixture,counts,rounds,smoke,environment:{node:process.version,fixtureSQLite:process.versions.sqlite,
    os:platform()+' '+release(),arch:process.arch,cpu:cpus()[0].model,logical:cpus().length,ram:totalmem()},runs:[] };
  for(let r=1;r<=rounds;r++){
    console.log(new Date().toISOString(),'Sitrepd',r,'start');
    const result = await trial(path,run,!smoke);
    report.runs.push({round:r,...result});
    writeFileSync(new URL(out+'.json',results),JSON.stringify(report)+'\n');
    console.log('Sitrepd',r,'ready ms',result.startup,'write/s',result.batch.at(-1).rate,'query/s',result.queries.rate);
  }
} finally { rmSync(temp,{recursive:true,force:true}); }
