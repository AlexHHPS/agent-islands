import {transaction} from './db.mjs';
import {assertTransition,NOTIFY_STATES,ACTIVE_STATES} from './states.mjs';

const now=()=>new Date().toISOString();
export const jobKey=id=>`JOB-${id}`;
export const parseJobKey=key=>{const m=/^JOB-([1-9][0-9]{0,15})$/.exec(key||'');return m?Number(m[1]):null};
export const attemptDir=number=>`attempt-${String(number).padStart(3,'0')}`;
const LEASE='active_job';

const toJob=row=>row&&({id:jobKey(row.id),state:row.state,project_id:row.project_id,title:row.title,implementer:row.implementer,profile:row.profile??null,created_at:row.created_at,updated_at:row.updated_at,result_sha:row.result_sha,changed:Boolean(row.result_sha&&row.result_sha!==row.base_sha),review:row.review??null,reason:row.reason,attempt:row.attempt,...(row.live?{live:true}:{})});
// A job row with the commit its current attempt started from, which tells a change from a report.
const JOB_ROWS='SELECT j.*,(SELECT a.base_sha FROM attempts a WHERE a.job_id=j.id AND a.number=j.attempt) AS base_sha FROM jobs j';

export class FactoryStore{
 constructor(db){this.db=db}
 run(sql,...args){return this.db.prepare(sql).run(...args)}
 get(sql,...args){return this.db.prepare(sql).get(...args)}
 all(sql,...args){return this.db.prepare(sql).all(...args)}

 syncProjects(projects,principals=[]){
  transaction(this.db,()=>{
   for(const p of projects)this.run('INSERT INTO projects VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,config=excluded.config,updated_at=excluded.updated_at',p.id,p.name,JSON.stringify(p),now());
   for(const id of ['owner',...principals])this.run('INSERT OR IGNORE INTO principals VALUES(?,?)',id,now());
   this.run('INSERT OR IGNORE INTO identity_links VALUES(?,?,?,?)','local','owner','owner',now());
  });
 }
 hasPrincipal(id){return Boolean(this.get('SELECT 1 FROM principals WHERE id=?',id))}

 createJob(input){
  return transaction(this.db,()=>{
   const {channel,source_message_id,principal}=input.source;
   const existing=this.get('SELECT * FROM jobs WHERE channel=? AND source_message_id=? AND idempotency_key=?',channel,source_message_id,input.idempotency_key);
   if(existing)return {job:toJob(existing),created:false};
   const at=now(),{lastInsertRowid}=this.run('INSERT INTO jobs(project_id,title,prompt,base_commit,implementer,profile,state,channel,source_message_id,principal,idempotency_key,input_dir,live,after_job,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',input.project_id,input.title,input.prompt,input.base_commit??null,input.execution.implementer,input.execution.profile??null,'queued',channel,source_message_id,principal,input.idempotency_key,input.input_dir??null,input.live?1:0,input.after_job??null,at,at);
   const id=Number(lastInsertRowid);
   this.addEventRaw(id,'created',{state:'queued',project_id:input.project_id,implementer:input.execution.implementer});
   return {job:this.job(id),created:true};
  });
 }
 jobRow(id){return this.get(`${JOB_ROWS} WHERE j.id=?`,id)}
 job(id){return toJob(this.jobRow(id))}
 jobs(){return this.all(`${JOB_ROWS} ORDER BY j.id DESC LIMIT 200`).map(toJob)}
 // The owner's decision on a finished job. It is recorded once and never changes the job's state.
 review(jobId,decision,detail={}){return transaction(this.db,()=>{this.run('UPDATE jobs SET review=?,updated_at=? WHERE id=?',decision,now(),jobId);this.addEventRaw(jobId,'review',{decision,...detail});return this.job(jobId)})}
 activeJobRows(){return this.all(`SELECT * FROM jobs WHERE state IN (${ACTIVE_STATES.map(()=>'?').join(',')}) ORDER BY id`,...ACTIVE_STATES)}

 addEventRaw(jobId,type,data){
  const seq=(this.get('SELECT MAX(seq) AS seq FROM events WHERE job_id=?',jobId).seq??0)+1;
  this.run('INSERT INTO events(job_id,seq,type,data,ts) VALUES(?,?,?,?,?)',jobId,seq,type,JSON.stringify(data??{}),now());
  return seq;
 }
 addEvent(jobId,type,data){return transaction(this.db,()=>this.addEventRaw(jobId,type,data))}
 events(jobId,after=0,limit=500){return this.all('SELECT seq,type,data,ts FROM events WHERE job_id=? AND seq>? ORDER BY seq LIMIT ?',jobId,after,limit).map(e=>({...e,data:JSON.parse(e.data)}))}

 transitionRaw(jobId,to,{reason=null,resultSha}={}){
  const row=this.jobRow(jobId);assertTransition(row.state,to);
  this.run('UPDATE jobs SET state=?,reason=?,result_sha=COALESCE(?,result_sha),updated_at=? WHERE id=?',to,reason,resultSha??null,now(),jobId);
  this.addEventRaw(jobId,'state',{from:row.state,to,reason});
  if(NOTIFY_STATES.includes(to)){
   const attempt=this.get('SELECT id FROM attempts WHERE job_id=? AND number=?',jobId,row.attempt);
   const artifactCount=attempt?this.get('SELECT COUNT(*) AS n FROM artifacts WHERE attempt_id=?',attempt.id).n:0;
   this.run('INSERT INTO notification_outbox(job_id,state,channel,source_message_id,artifact_count,created_at) VALUES(?,?,?,?,?,?)',jobId,to,row.channel,row.source_message_id,artifactCount,now());
  }
  if(!ACTIVE_STATES.includes(to)){
   this.run('UPDATE attempts SET ended_at=? WHERE job_id=? AND number=? AND ended_at IS NULL',now(),jobId,row.attempt);
   this.run('DELETE FROM resource_leases WHERE name=? AND job_id=?',LEASE,jobId);
  }
  return this.job(jobId);
 }
 transition(jobId,to,options){return transaction(this.db,()=>this.transitionRaw(jobId,to,options))}

 /** Takes the single active-job lease, moves the oldest queued job to preparing and opens its attempt atomically. */
 claimNextJob(pid){
  return transaction(this.db,()=>{
   if(this.lease())return null;
   const row=this.get("SELECT * FROM jobs WHERE state='queued' ORDER BY id LIMIT 1");
   if(!row)return null;
   const at=now(),number=row.attempt+1;
   this.run('INSERT INTO resource_leases VALUES(?,?,?,?,?)',LEASE,row.id,pid,at,at);
   this.run('UPDATE jobs SET attempt=? WHERE id=?',number,row.id);
   this.run('INSERT INTO attempts(job_id,number,workspace,created_at) VALUES(?,?,?,?)',row.id,number,`${jobKey(row.id)}/${attemptDir(number)}`,at);
   this.transitionRaw(row.id,'preparing');
   return this.jobRow(row.id);
  });
 }
 lease(){return this.get('SELECT * FROM resource_leases WHERE name=?',LEASE)}
 adoptLease(pid){this.run('UPDATE resource_leases SET holder_pid=?,heartbeat_at=? WHERE name=?',pid,now(),LEASE)}
 heartbeat(pid){this.run('UPDATE resource_leases SET heartbeat_at=? WHERE name=? AND holder_pid=?',now(),LEASE,pid)}

 attempt(jobId){const row=this.jobRow(jobId);return this.get('SELECT * FROM attempts WHERE job_id=? AND number=?',jobId,row.attempt)}
 attemptCount(jobId){return this.get('SELECT COUNT(*) AS n FROM attempts WHERE job_id=?',jobId).n}
 updateAttempt(id,{baseSha,resultSha}){this.run('UPDATE attempts SET base_sha=COALESCE(?,base_sha),result_sha=COALESCE(?,result_sha) WHERE id=?',baseSha??null,resultSha??null,id)}
 startStep(attemptId,name){return Number(this.run('INSERT INTO steps(attempt_id,name,status,started_at) VALUES(?,?,?,?)',attemptId,name,'running',now()).lastInsertRowid)}
 endStep(id,status,detail=null){this.run('UPDATE steps SET status=?,detail=?,ended_at=? WHERE id=?',status,detail,now(),id)}

 saveSession(attemptId,{sessionId,harness,providerSessionId,state}){this.run('INSERT INTO sessions(attempt_id,session_id,harness,provider_session_id,state,created_at) VALUES(?,?,?,?,?,?)',attemptId,sessionId,harness,providerSessionId??null,state??'running',now())}
 session(attemptId){return this.get('SELECT * FROM sessions WHERE attempt_id=? ORDER BY id DESC LIMIT 1',attemptId)}
 sessionById(sessionId){return this.get('SELECT * FROM sessions WHERE session_id=?',sessionId)}
 lastSessionResult(jobId){const e=this.get("SELECT data FROM events WHERE job_id=? AND type='session.result' ORDER BY seq DESC LIMIT 1",jobId);return e?JSON.parse(e.data).data:null}
 /** The newest usage report of each profile an implementer ran under, from its jobs' session events. */
 lastUsageLimits(implementer){
  const seen=new Map();
  for(const r of this.all("SELECT j.profile AS profile,e.data AS data,e.ts AS ts FROM events e JOIN jobs j ON j.id=e.job_id WHERE e.type='session.usage_limits' AND j.implementer=? ORDER BY e.id DESC LIMIT 500",implementer))
   if(!seen.has(r.profile))seen.set(r.profile,{profile:r.profile,windows:JSON.parse(r.data).data?.windows??null,ts:r.ts});
  return [...seen.values()];
 }
 recordSessionEvent(jobId,sessionId,event){
  transaction(this.db,()=>{
   const s=this.get('SELECT last_seq FROM sessions WHERE session_id=?',sessionId);
   if(!s||event.seq<=s.last_seq)return;
   this.run("UPDATE sessions SET last_seq=?,state=CASE WHEN ? THEN 'completed' ELSE state END WHERE session_id=?",event.seq,event.type==='result'?1:0,sessionId);
   this.addEventRaw(jobId,`session.${event.type}`,{seq:event.seq,data:event.data});
  });
 }
 setCancelRequested(jobId){this.run('UPDATE jobs SET cancel_requested=1,updated_at=? WHERE id=?',now(),jobId)}

 /** Caller wraps this in the transaction that records the resulting state. */
 saveArtifacts(attemptId,artifacts){for(const a of artifacts)this.run('INSERT OR REPLACE INTO artifacts(attempt_id,path,sha256,bytes) VALUES(?,?,?,?)',attemptId,a.path,a.sha256,a.bytes)}
 artifacts(jobId){const a=this.attempt(jobId);return a?this.all('SELECT path,sha256,bytes FROM artifacts WHERE attempt_id=? ORDER BY path',a.id):[]}

 // A feedback session someone asked the owner for: it stays open until the owner sends its notes, which become a job.
 createFeedbackSession(input){const at=now();this.run('INSERT INTO feedback_sessions VALUES(?,?,?,?,?,?,?,?,?,?,?)',input.id,input.project_id,input.platform,JSON.stringify(input.target),input.source.channel,input.source.source_message_id,input.source.principal,'open',null,at,at);return this.feedbackSession(input.id)}
 feedbackSessionRow(id){return this.get('SELECT * FROM feedback_sessions WHERE id=?',id)}
 feedbackSession(id){const r=this.feedbackSessionRow(id);return r&&{id:r.id,project_id:r.project_id,platform:r.platform,state:r.state,job_id:r.job_id?jobKey(r.job_id):null,created_at:r.created_at,updated_at:r.updated_at}}
 closeFeedbackSession(id,state,jobId=null){this.run("UPDATE feedback_sessions SET state=?,job_id=?,updated_at=? WHERE id=? AND state='open'",state,jobId,now(),id);return this.feedbackSession(id)}

 // A feedback session reaches the factory in rounds. Sent by rounds, each is a job that starts from the one before;
 // live, every round is a turn of the same job's agent session.
 addRound(input){const at=now();this.run('INSERT INTO feedback_rounds VALUES(?,?,?,?,?,?,?,?,?,?,?)',input.feedback_id,input.round,input.job_id,input.mode,input.state,input.prompt,input.input_dir??null,JSON.stringify(input.notes),null,at,at)}
 round(feedbackId,round){return this.get('SELECT * FROM feedback_rounds WHERE feedback_id=? AND round=?',feedbackId,round)}
 rounds(feedbackId){return this.all('SELECT * FROM feedback_rounds WHERE feedback_id=? ORDER BY round',feedbackId)}
 jobRounds(jobId){return this.all('SELECT * FROM feedback_rounds WHERE job_id=? ORDER BY round',jobId)}
 setRound(feedbackId,round,{state,reply}){this.run('UPDATE feedback_rounds SET state=?,reply=COALESCE(?,reply),updated_at=? WHERE feedback_id=? AND round=?',state,reply??null,now(),feedbackId,round)}
 closeLive(jobId,stage=1){this.run('UPDATE jobs SET live_closed=MAX(live_closed,?),updated_at=? WHERE id=?',stage,now(),jobId)}
 /** A live session's agent has ended a turn and is given another: its session counts as running again. */
 reopenSession(sessionId){this.run("UPDATE sessions SET state='running' WHERE session_id=?",sessionId)}
 markSessionClosed(sessionId){this.run("UPDATE sessions SET state='closed' WHERE session_id=? AND state!='completed'",sessionId)}

 notifications(after=0){return this.all('SELECT n.id,n.job_id,n.state,n.channel,n.source_message_id,n.artifact_count,n.created_at FROM notification_outbox n WHERE n.id>? AND n.acked_at IS NULL ORDER BY n.id LIMIT 200',after).map(n=>({...n,job_id:jobKey(n.job_id)}))}
 ackNotification(id){return this.run('UPDATE notification_outbox SET acked_at=COALESCE(acked_at,?) WHERE id=?',now(),id).changes>0}
}
