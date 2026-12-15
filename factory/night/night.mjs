import {mkdirSync,writeFileSync,appendFileSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {readUsage,isLimitText,parseReset} from './usage.mjs';

export const DEFAULTS={wake:'07:30',reserve_percent:20,retry_minutes:45,run_minutes:90,max_tasks:6,max_failures:4,order:['claude-code','codex','vibe','hermes']};
const ENDED=['ready_for_review','failed','cancelled','blocked'];
const clock=ms=>new Date(ms).toTimeString().slice(0,5);
/** The calendar day of `ms` on this Mac, as YYYY-MM-DD. */
export const localDate=ms=>{const d=new Date(ms);return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`};

/** The next `HH:MM` after `now`, in ms. */
export function nextAt(text,now=Date.now()){
 const m=/^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(text).trim());
 if(!m)throw Error(`"${text}" is not a time such as 07:30`);
 const at=new Date(now);at.setHours(Number(m[1]),Number(m[2]),0,0);
 if(at.getTime()<=now)at.setDate(at.getDate()+1);
 return at.getTime();
}

/** The agents a task may run on, in order: its own, else the project's implementer and then the configured order. */
export function candidates(task,project,available,order){
 const allowed=h=>project.harnesses.includes(h)&&available[h]==='available';
 if(task.implementer)return allowed(task.implementer)?[task.implementer]:[];
 return [...new Set([project.implementer??'claude-code',...order])].filter(allowed);
}

/**
 * One night: gives each pinned task to an agent that still has usage, moves it to the next agent when one
 * reports its limit, and stops at the wake time. Jobs go through the factory, so every result waits for review.
 */
export async function runNight({api,queue,projects,settings={},until,out,now=Date.now,sleep=ms=>delay(ms),usage=readUsage,log=()=>{},dryRun=false}){
 const cfg={...DEFAULTS,...settings},blocked=new Map(),events=[],started=now(),night=new Date(started).toISOString(),given=new Set();
 mkdirSync(out,{recursive:true,mode:0o700});
 const emit=(type,data)=>{const event={ts:new Date(now()).toISOString(),type,...data};events.push(event);appendFileSync(join(out,'events.jsonl'),JSON.stringify(event)+'\n');log(event)};
 const free=h=>!(blocked.get(h)>now());
 const profileOf=(project,h)=>project.harnessProfiles?.[h]??null;
 /** An agent under its reserve waits for its window, like one that reported a limit. */
 const withinBudget=(project,h)=>{
  const u=usage(h,profileOf(project,h),{now:now()});
  if(u.leftPercent===null||u.leftPercent>cfg.reserve_percent)return true;
  blocked.set(h,u.resetsAt??now()+cfg.retry_minutes*60000);
  emit('reserve',{agent:h,left:u.leftPercent,back:clock(blocked.get(h))});
  return false;
 };
 const health=(await api('GET','/v1/health')).body;
 if(!health?.daemon_connected)throw Error('Agent Islands is not running, so no agent can start.');
 let done=0;
 emit('start',{until:new Date(until).toISOString(),tasks:queue.read().filter(t=>t.status==='pending').length});
 while(now()<until&&done<cfg.max_tasks){
  const pending=queue.read().filter(t=>t.status==='pending');
  let pick=null;
  for(const task of pending){
   const project=projects().find(p=>p.id===task.project_id);
   if(!project){queue.update(task.id,()=>({status:'failed',reason:'The project is no longer registered.'}));emit('failed',{task:task.id,title:task.title,reason:'project not registered'});continue}
   if(given.has(task.id))continue;
   const failures=task.attempts.filter(a=>!a.limit),tried=new Set(failures.filter(a=>a.night===night).map(a=>a.implementer)),all=candidates(task,project,health.harnesses,cfg.order).filter(h=>!tried.has(h));
   // A task no agent finished tonight waits for the next night, until it has failed too often to be worth another.
   if(!all.length){
    given.add(task.id);
    if(failures.length>=cfg.max_failures){queue.update(task.id,()=>({status:'failed',reason:`It failed ${failures.length} times.`}));emit('failed',{task:task.id,title:task.title,reason:'failed too often'})}
    continue;
   }
   const agent=all.find(h=>free(h)&&withinBudget(project,h));
   if(agent){pick={task,project,agent};break}
  }
  if(!pick){
   const waiting=queue.read().some(t=>t.status==='pending'&&!given.has(t.id)),back=Math.min(...[...blocked.values()].filter(t=>t>now()));
   if(!waiting||!Number.isFinite(back)||back>=until)break;
   emit('wait',{back:clock(back)});
   await sleep(back-now()+1000);
   continue;
  }
  const {task,project,agent}=pick,key=`night-${task.id}-${task.attempts.length+1}`;
  if(dryRun){emit('would_run',{task:task.id,title:task.title,project:project.id,agent});queue.update(task.id,()=>({status:'skipped'}));done++;continue}
  const created=await api('POST','/v1/jobs',{project_id:project.id,title:task.title,prompt:task.prompt,base_commit:null,execution:{implementer:agent},source:{channel:'night',source_message_id:key,principal:'owner'},idempotency_key:key});
  const jobId=created.body?.job?.id;
  if(!jobId){
   const reason=created.body?.error?.message??`The factory answered ${created.status}.`;
   queue.update(task.id,t=>({attempts:[...t.attempts,{night,implementer:agent,job:null,state:'rejected',reason,limit:false}]}));
   emit('rejected',{task:task.id,agent,reason});continue;
  }
  queue.update(task.id,()=>({status:'running'}));
  emit('run',{task:task.id,title:task.title,project:project.id,agent,job:jobId});
  const job=await follow({api,jobId,deadline:now()+cfg.run_minutes*60000,now,sleep});
  const text=job.state==='ready_for_review'?'':await sessionText(api,jobId);
  const limit=job.state!=='ready_for_review'&&isLimitText(text);
  if(limit){blocked.set(agent,parseReset(text,now())??now()+cfg.retry_minutes*60000);emit('limit',{agent,job:jobId,back:clock(blocked.get(agent))})}
  const attempt={night,implementer:agent,job:jobId,state:job.state,reason:job.reason??null,limit};
  queue.update(task.id,t=>({status:job.state==='ready_for_review'?'done':'pending',attempts:[...t.attempts,attempt]}));
  if(job.state==='ready_for_review'){done++;emit('done',{task:task.id,title:task.title,agent,job:jobId})}
  else emit('stopped',{task:task.id,agent,job:jobId,state:job.state,reason:job.reason??null});
 }
 // A task still marked as running or pending keeps its place for the next night.
 for(const task of queue.read().filter(t=>t.status==='running'))queue.update(task.id,()=>({status:'pending'}));
 emit('end',{done});
 const report=renderReport({events,tasks:queue.read(),started,ended:now()});
 writeFileSync(join(out,'REPORT.md'),report);
 return {done,report,events};
}

async function follow({api,jobId,deadline,now,sleep}){
 let cancelled=false;
 for(;;){
  const job=(await api('GET',`/v1/jobs/${jobId}`)).body?.job;
  if(job&&ENDED.includes(job.state)){
   // A blocked job holds the factory's single slot until it is cancelled.
   if(job.state==='blocked')await api('POST',`/v1/jobs/${jobId}/cancel`);
   return job;
  }
  if(!cancelled&&now()>deadline){cancelled=true;await api('POST',`/v1/jobs/${jobId}/cancel`)}
  await sleep(5000);
 }
}

async function sessionText(api,jobId){
 const events=(await api('GET',`/v1/jobs/${jobId}/events`)).body?.events??[];
 return events.filter(e=>e.type==='error'||e.type.startsWith('session.')).map(e=>JSON.stringify(e.data)).join('\n').slice(-6000);
}

/** The morning report: what was finished and where it waits, what stopped and why, and what stays queued. */
export function renderReport({events,tasks,started,ended}){
 const ran=new Set(events.filter(e=>e.type==='run').map(e=>e.task)),mine=tasks.filter(t=>ran.has(t.id));
 const last=t=>t.attempts[t.attempts.length-1];
 const line=t=>`- **${t.title}** (${t.project_id}) · ${t.attempts.map(a=>`${a.implementer} ${a.job??''} ${a.limit?'hit its limit':a.state}`.replace(/\s+/g,' ')).join(' → ')}`;
 const done=mine.filter(t=>t.status==='done'),open=mine.filter(t=>t.status!=='done'),limits=events.filter(e=>e.type==='limit'||e.type==='reserve');
 const queued=tasks.filter(t=>t.status==='pending'&&!ran.has(t.id));
 return [`# Night report · ${localDate(started)}`,'',`${clock(started)} → ${clock(ended)} · ${done.length} done · ${open.length} not finished · ${limits.length} limits reached`,'',
  '## Ready for your review',...(done.length?done.map(t=>`${line(t)}\n  Branch \`job/${last(t).job}\` in the project repository; nothing was pushed.`):['Nothing finished tonight.']),'',
  '## Not finished',...(open.length?open.map(t=>`${line(t)}${t.status==='pending'?'\n  Stays in the queue for the next night.':`\n  ${t.reason??last(t)?.reason??''}`}`):['Nothing.']),'',
  '## Agents',...(limits.length?limits.map(e=>`- ${e.agent}: ${e.type==='limit'?'reported its limit':`kept its reserve (${e.left}% left)`} · back at ${e.back}`):['No agent reached a limit.']),'',
  '## Still queued',...(queued.length?queued.map(t=>`- ${t.title} (${t.project_id})`):['Nothing.']),''].join('\n');
}
