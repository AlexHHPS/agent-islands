import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync,readFileSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {codexWindows,codexLimitsIn,codexUsage,claudeWindows,budget,isLimitText,parseReset} from '../factory/night/usage.mjs';
import {NightQueue} from '../factory/night/queue.mjs';
import {runNight,nextAt,candidates,renderReport} from '../factory/night/night.mjs';

const root=mkdtempSync(join(tmpdir(),'fnight-'));
try{
 const NOW=new Date(2026,11,14,23,30).getTime();
 // Usage: Codex keeps its windows in its session files.
 const line=limits=>JSON.stringify({type:'event_msg',payload:{type:'token_count',rate_limits:limits}});
 const limits={primary:{used_percent:87,window_minutes:300,resets_at:(NOW+3600000)/1000},secondary:{used_percent:13,window_minutes:10080,resets_at:(NOW+86400000)/1000}};
 assert.deepEqual(codexWindows(limits,NOW).map(w=>w.leftPercent),[13,87]);
 assert.equal(codexWindows({primary:{used_percent:99,window_minutes:300,resets_at:(NOW-1000)/1000}},NOW)[0].leftPercent,100,'a window that reset is full');
 assert.deepEqual(codexLimitsIn(['{"a":1}',line(limits),'{"rate_limits":{broken'].join('\n')),limits);
 assert.equal(codexLimitsIn('{"a":1}'),null);
 const sessions=join(root,'.codex-personal/sessions/2026/12/14');mkdirSync(sessions,{recursive:true});
 writeFileSync(join(sessions,'rollout-a.jsonl'),line(limits)+'\n');
 const used=codexUsage('codex-personal',{home:root,now:NOW});
 assert.equal(used.leftPercent,13);assert.equal(used.resetsAt,NOW+3600000);assert.match(used.note,/5h 13% left · week 87% left/);
 assert.equal(codexUsage(null,{home:root,now:NOW}).leftPercent,null,'no sessions, no report');
 assert.deepEqual(used.windows.map(w=>[w.window,w.leftPercent]),[['5h',13],['week',87]]);assert.ok(used.asOf>0);
 const claude=budget(claudeWindows({five_hour:{utilization:0.9,resetsAt:(NOW-1000)/1000},seven_day:{utilization:0.4,resetsAt:(NOW+86400000)/1000},other:{}},NOW),NOW);
 assert.deepEqual(claude.windows,[{window:'5h',leftPercent:100,resetsAt:null},{window:'week',leftPercent:60,resetsAt:NOW+86400000}],'a window that already reset is full again');
 assert.equal(claude.leftPercent,60);assert.equal(budget(claudeWindows(null,NOW)).leftPercent,null);
 assert.ok(isLimitText('You have hit your limit. Resets at 3am'));assert.ok(isLimitText('HTTP 429 Too Many Requests'));assert.ok(!isLimitText('All tests pass.'));
 assert.equal(parseReset('try again in 20 minutes',NOW),NOW+20*60000);
 assert.equal(parseReset('limit reached, resets at 3am',NOW),new Date(2026,11,15,3,0).getTime());
 assert.equal(parseReset('usage limit reached',NOW),null);
 assert.equal(nextAt('07:30',NOW),new Date(2026,11,15,7,30).getTime());
 assert.throws(()=>nextAt('25:00',NOW),/not a time/);

 // Queue: tasks are kept in a private file.
 const queue=new NightQueue(join(root,'state/night-queue.json'));
 assert.deepEqual(queue.read(),[]);
 const first=queue.pin({project_id:'demo',text:'Add a health page\nwith details',now:NOW}),second=queue.pin({project_id:'demo',text:'Fix the login bug',now:NOW}),third=queue.pin({project_id:'gone',text:'Lost',now:NOW});
 assert.equal(first.title,'Add a health page');assert.equal(first.prompt,'Add a health page\nwith details');
 assert.equal(statSync(join(root,'state/night-queue.json')).mode&0o777,0o600);
 assert.equal(queue.read().length,3);

 const project={id:'demo',harnesses:['claude-code','codex','vibe'],implementer:'codex',harnessProfiles:{codex:'codex-personal'}};
 const available={'claude-code':'available',codex:'available',vibe:'missing',hermes:'available',pi:'missing'};
 assert.deepEqual(candidates({implementer:null},project,available,['claude-code','codex','vibe','hermes']),['codex','claude-code']);
 assert.deepEqual(candidates({implementer:'vibe'},project,available,[]),[]);

 // A night on a fake factory: codex is under its reserve, claude reports a limit on the first task and comes back.
 let clockNow=NOW;const posted=[],cancelled=[];
 const script={1:{state:'failed',reason:'The agent session ended with an error.',text:'You have hit your limit, try again in 30 minutes'},2:{state:'ready_for_review'},3:{state:'blocked',reason:'lost'},4:{state:'ready_for_review'}};
 const api=async(method,path,body)=>{
  if(path==='/v1/health')return {status:200,body:{daemon_connected:true,harnesses:available}};
  if(method==='POST'&&path==='/v1/jobs'){posted.push(body);return {status:201,body:{job:{id:`JOB-${posted.length}`,state:'queued'}}}}
  const cancel=/^\/v1\/jobs\/(JOB-\d+)\/cancel$/.exec(path);if(cancel){cancelled.push(cancel[1]);return {status:200,body:{}}}
  const events=/^\/v1\/jobs\/JOB-(\d+)\/events$/.exec(path);if(events)return {status:200,body:{events:[{type:'session.message',data:{text:script[events[1]].text??'done'}}]}};
  const job=/^\/v1\/jobs\/JOB-(\d+)$/.exec(path);return {status:200,body:{job:{id:`JOB-${job[1]}`,...script[job[1]]}}};
 };
 const usage=(harness)=>harness==='codex'?{leftPercent:10,resetsAt:NOW+9*3600000,note:''}:{leftPercent:null,resetsAt:null,note:''};
 const out=join(root,'night-1');
 const night=await runNight({api,queue,projects:()=>[project],until:NOW+8*3600000,out,now:()=>clockNow,sleep:async ms=>{clockNow+=ms},usage});
 assert.deepEqual(posted.map(b=>[b.title,b.execution.implementer,b.source.channel,b.source.principal]),[
  ['Add a health page','claude-code','night','owner'],['Add a health page','claude-code','night','owner'],['Fix the login bug','claude-code','night','owner']]);
 assert.equal(new Set(posted.map(b=>b.idempotency_key)).size,3);
 assert.ok(clockNow>=NOW+30*60000,'waited for the window that reset');
 assert.deepEqual(cancelled,['JOB-3'],'a blocked job is cancelled so the factory is free');
 const after=queue.read();
 assert.deepEqual(after.map(t=>t.status),['done','pending','failed'],'a task no agent finished waits for the next night');
 assert.deepEqual(after[0].attempts.map(a=>[a.job,a.limit]),[['JOB-1',true],['JOB-2',false]]);
 assert.equal(night.done,1);
 const report=readFileSync(join(out,'REPORT.md'),'utf8');
 assert.match(report,/1 done · 1 not finished · 2 limits reached/);assert.match(report,/job\/JOB-2/);assert.match(report,/codex: kept its reserve \(10% left\)/);assert.match(report,/claude-code: reported its limit/);
 assert.ok(readFileSync(join(out,'events.jsonl'),'utf8').trim().split('\n').length>=8);
 assert.equal(after[2].reason,'The project is no longer registered.');

 // A run past its time is cancelled once and the task keeps its place when no other agent can take it.
 const slow=new NightQueue(join(root,'state/slow.json'));slow.pin({project_id:'demo',text:'Long task',implementer:'claude-code',now:NOW});
 clockNow=NOW;const stops=[];let polls=0;
 const slowApi=async(method,path)=>{
  if(path==='/v1/health')return {status:200,body:{daemon_connected:true,harnesses:available}};
  if(method==='POST'&&path==='/v1/jobs')return {status:201,body:{job:{id:'JOB-9'}}};
  if(path.endsWith('/cancel')){stops.push(path);return {status:200,body:{}}}
  if(path.endsWith('/events'))return {status:200,body:{events:[]}};
  return {status:200,body:{job:{id:'JOB-9',state:stops.length&&++polls>1?'cancelled':'implementing'}}};
 };
 await runNight({api:slowApi,queue:slow,projects:()=>[project],settings:{run_minutes:1},until:NOW+3600000,out:join(root,'night-2'),now:()=>clockNow,sleep:async ms=>{clockNow+=ms},usage});
 assert.equal(stops.length,1);assert.equal(slow.read()[0].status,'pending');assert.equal(slow.read()[0].attempts[0].state,'cancelled');
 // After too many failed nights the task is given up.
 slow.update(slow.read()[0].id,t=>({attempts:[1,2,3,4].map(n=>({...t.attempts[0],night:'earlier-'+n}))}));
 await runNight({api:slowApi,queue:slow,projects:()=>[{...project,harnesses:[]}],until:NOW+3600000,out:join(root,'night-2b'),now:()=>clockNow,sleep:async ms=>{clockNow+=ms},usage});
 assert.equal(slow.read()[0].status,'failed');assert.match(slow.read()[0].reason,/failed 4 times/);

 // A dry run starts nothing, and the app must be running for a real one.
 const dry=new NightQueue(join(root,'state/dry.json'));dry.pin({project_id:'demo',text:'Plan only',now:NOW});
 const calls=[];
 const dryNight=await runNight({api:async(m,p)=>{calls.push(m+' '+p);return {status:200,body:{daemon_connected:true,harnesses:available}}},queue:dry,projects:()=>[project],until:NOW+3600000,out:join(root,'night-3'),now:()=>NOW,usage,dryRun:true});
 assert.deepEqual(calls,['GET /v1/health']);assert.equal(dryNight.events.find(e=>e.type==='would_run').agent,'claude-code');
 await assert.rejects(runNight({api:async()=>({status:200,body:{daemon_connected:false,harnesses:{}}}),queue:dry,projects:()=>[project],until:NOW+1,out:join(root,'night-4'),now:()=>NOW}),/not running/);
 assert.match(renderReport({events:[],tasks:[],started:NOW,ended:NOW}),/Nothing finished tonight/);
 console.log('PASS factory night: usage, queue, limits, takeover and report');
}finally{rmSync(root,{recursive:true,force:true})}
