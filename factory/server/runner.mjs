import {join} from 'node:path';
import {transaction} from './db.mjs';
import {jobKey,attemptDir} from './store.mjs';
import {addWorktree,commitPending,resolveCommit,diff} from './git.mjs';
import {runRecipe,writeManifest,collectReport,REPORT_DIR} from './artifacts.mjs';
import {writeFileSync,mkdirSync,existsSync,realpathSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {TERMINAL_STATES} from './states.mjs';
import {followSession,untilConnected,BlockedError} from './session-follow.mjs';
import {placeInput,addInput,removeInput,dropInput,CLOSING_TURN} from './feedback.mjs';

const HEARTBEAT_MS=5000,INTERRUPT_TIMEOUT_MS=15000,CANCEL_WAIT_MS=2000,CLOSE_TIMEOUT_MS=5000,TURN_POLL_MS=400;
const NO_CHANGES='No changes: the result is the agent\'s report.';
class JobFailure extends Error{}
const CANCELLED='The job was cancelled on request.';
// Every agent is asked for a report a person can read; the factory collects it with the job's results.
const REPORT_NOTE=`\n\nWhen you finish, write a short report for the product owner in ${REPORT_DIR}/REPORT.md: what changed or what you found, how to try it and any open question. A task that only asks you to check, validate or answer something needs no change to the project: then the report and your closing reply are the result. When the result is something a person can see and you can run it, run it and put screenshots of it working beside the report (png or jpg, at most six); if you could not run it, say so in the report. That folder is collected with the results of this job and is not committed.`;
const realPath=path=>existsSync(path)?realpathSync(path):path;

/** Drives one job at a time through preparing → implementing → validating → ready_for_review. */
export class Runner{
 constructor({store,control,config,project,log=()=>{}}){
  Object.assign(this,{store,control,config,project,log});
  this.active=null;this.abort=null;this.ready=false;
 }
 start(){
  this.heartbeat=setInterval(()=>this.store.heartbeat(process.pid),HEARTBEAT_MS);
  this.reconcile();this.ready=true;this.tick();
  this.poll=setInterval(()=>this.tick(),1000);
  return this;
 }
 stop(){clearInterval(this.heartbeat);clearInterval(this.poll)}

 /** Before any new job starts, resumes the attempt a previous process left active. */
 reconcile(){
  for(const row of this.store.activeJobRows()){
   this.store.adoptLease(process.pid);
   this.store.addEvent(row.id,'reconciled',{state:row.state,attempt:row.attempt});
   this.run(row.id,true);
  }
 }

 async cancel(jobId){
  const row=this.store.jobRow(jobId);
  const inputs=()=>{for(const name of [row.input_dir,...this.store.jobRounds(jobId).map(r=>r.input_dir)])if(name)dropInput(this.config.home,name)};
  if(row.state==='queued'){inputs();return this.store.transition(jobId,'cancelled',{reason:CANCELLED})}
  this.store.setCancelRequested(jobId);
  this.store.addEvent(jobId,'cancel_requested',{state:row.state});
  const attempt=this.store.attempt(jobId),session=attempt&&this.store.session(attempt.id);
  // A blocked job reached that state because Islands reported no running turn, so it moves to cancelled without an interrupt.
  if(session&&session.state!=='completed'&&row.state==='implementing'&&!await this.interruptSession(jobId,session))return this.store.job(jobId);
  const active=this.active;
  if(active?.jobId===jobId){
   this.abort.abort(Error(CANCELLED));
   // The request answers within a bounded time; the job becomes cancelled once its last process has stopped.
   if(!await Promise.race([active.done.then(()=>true),delay(CANCEL_WAIT_MS,false,{ref:false})])){
    this.store.addEvent(jobId,'cancel_pending',{reason:'The job is still stopping its running step.'});
    return this.store.job(jobId);
   }
  }
  if(!TERMINAL_STATES.includes(this.store.jobRow(jobId).state))this.store.transition(jobId,'cancelled',{reason:CANCELLED});
  inputs();
  await this.closeSession(jobId);
  if(active?.jobId!==jobId)this.cleanup?.request(jobId);
  return this.store.job(jobId);
 }

 /** True once Islands confirms the harness process ended; otherwise records cancel_pending. */
 async interruptSession(jobId,session){
  try{await this.control.request('session.interrupt',{sessionId:session.session_id},INTERRUPT_TIMEOUT_MS)}
  catch(error){
   const pending=reason=>{this.store.addEvent(jobId,'cancel_pending',{reason});return false};
   if(error.code==='not_running'){
    // After an app relaunch the session is detached: the app no longer holds the process, so it cannot vouch that it ended.
    const listed=await this.control.request('session.list').then(r=>r.sessions?.find(s=>s.sessionId===session.session_id),()=>null);
    if(!listed||['running','detached'].includes(listed.state))return pending('Agent Islands cannot confirm that the agent session stopped.');
   }
   else if(error.code!=='not_found')return pending(error.message);
  }
  this.store.addEvent(jobId,'interrupt_confirmed',{sessionId:session.session_id});
  return true;
 }

 /** Removes a finished job's session from the app; a failure leaves the job state as it is. */
 async closeSession(jobId){
  const attempt=this.store.attempt(jobId),session=attempt&&this.store.session(attempt.id);
  if(!session||!TERMINAL_STATES.includes(this.store.jobRow(jobId).state))return;
  try{
   await this.control.request('session.close',{sessionId:session.session_id},CLOSE_TIMEOUT_MS);
   this.store.markSessionClosed(session.session_id);
  }
  catch(error){this.log(`${jobKey(jobId)} session close failed: ${error.message}`)}
 }

 tick(){
  if(!this.ready||this.active)return;
  const row=this.store.claimNextJob(process.pid);
  if(row)this.run(row.id);
 }
 run(jobId,resume=false){
  this.abort=new AbortController();
  this.active={jobId,done:this.drive(jobId,this.abort.signal,resume).finally(()=>this.closeSession(jobId)).finally(()=>{
   // A finished job no longer needs the copy of its input files.
   const row=this.store.jobRow(jobId);
   if(row&&TERMINAL_STATES.includes(row.state)){
    for(const name of [row.input_dir,...this.store.jobRounds(jobId).map(r=>r.input_dir)])if(name)dropInput(this.config.home,name);
    this.cleanup?.request(jobId);
   }
   this.active=null;this.abort=null;setImmediate(()=>this.tick())})};
  return this.active.done;
 }

 async drive(jobId,signal,resume){
  try{
   for(let row=this.store.jobRow(jobId);['preparing','implementing','validating'].includes(row.state);row=this.store.jobRow(jobId)){
    const attempt=this.store.attempt(jobId),project=this.project(row.project_id);
    // An unconfirmed cancel keeps following a started session until it ends; anything else stops here.
    if(row.cancel_requested&&(row.state!=='implementing'||!this.store.session(attempt.id)))return this.store.transition(jobId,'cancelled',{reason:CANCELLED});
    if(row.state==='preparing'){await this.prepare(row,attempt,project,signal);this.store.transition(jobId,'implementing')}
    else if(row.state==='implementing')await this.implement(row,attempt,project,signal,resume);
    else await this.validate(row,attempt,project,signal);
    resume=false;
   }
  }catch(error){
   const row=this.store.jobRow(jobId);
   if(!['preparing','implementing','validating'].includes(row.state))return;
   // A session the app lost or stopped mid-turn stays blocked even with a cancel pending: only the operator's cancel of the blocked job ends it.
   if(error instanceof BlockedError)this.store.transition(jobId,'blocked',{reason:error.message});
   else if(row.cancel_requested)this.store.transition(jobId,'cancelled',{reason:CANCELLED});
   else{
    this.log(`${jobKey(jobId)} failed: ${error.stack}`);
    this.store.addEvent(jobId,'error',{message:String(error.message).slice(0,2000)});
    this.store.transition(jobId,'failed',{reason:error instanceof JobFailure?error.message:'The job stopped because of an unexpected error.'});
   }
  }
 }

 workspace(attempt){return join(this.config.home,'workspaces',attempt.workspace)}
 artifactDir(row,attempt){return join(this.config.home,'artifacts',jobKey(row.id),attemptDir(attempt.number))}

 async prepare(row,attempt,project,signal){
  const step=this.store.startStep(attempt.id,'prepare');
  // A later round of the same feedback starts from what the round before left, when that one ended well.
  // A round that failed, was cancelled or was dismissed is skipped: the work continues from the last result that stands.
  let before=row.after_job?this.store.jobRow(row.after_job):null;
  for(let hops=0;before&&hops<200&&!(before.state==='ready_for_review'&&before.result_sha&&before.review!=='dismissed');hops++)before=before.after_job?this.store.jobRow(before.after_job):null;
  const sha=await resolveCommit(project.repo,before?.result_sha||row.base_commit||project.default_branch||'HEAD');
  await addWorktree(project.repo,this.workspace(attempt),`job/${jobKey(row.id)}`,sha,{signal});
  // Feedback images travel into the workspace; they are taken out again before anything is committed.
  if(row.input_dir&&!placeInput(this.config.home,row.input_dir,this.workspace(attempt)))throw new JobFailure('The files of this job are no longer available.');
  this.store.updateAttempt(attempt.id,{baseSha:sha});
  this.store.endStep(step,'done',sha);
 }

 async implement(row,attempt,project,signal,resume){
  const step=this.store.startStep(attempt.id,resume?'implement-resume':'implement');
  let session=this.store.session(attempt.id);
  if(!session){
   await untilConnected(this.control,signal);
   // A restart between session.start and saving its id must adopt the app's session instead of opening a second one.
   const root=realPath(this.workspace(attempt));
   const started=(resume&&(await this.control.request('session.list')).sessions?.find(s=>s.jobId===jobKey(row.id)&&realPath(s.projectRoot)===root))||await this.control.request('session.start',{jobId:jobKey(row.id),projectRoot:this.workspace(attempt),harness:row.implementer,prompt:row.live?row.prompt:row.prompt+REPORT_NOTE,allowedTools:project.allowedTools,...(row.profile?{profile:row.profile}:{})});
   this.store.saveSession(attempt.id,{sessionId:started.sessionId,harness:row.implementer,providerSessionId:started.providerSessionId,state:started.state});
   session=this.store.session(attempt.id);
   // A cancel that arrived while session.start was in flight found no session to interrupt.
   if(this.store.jobRow(row.id).cancel_requested){
    if(await this.interruptSession(row.id,session))throw Error(CANCELLED);
    signal=undefined;
   }
  }
  let result=await followSession({store:this.store,control:this.control,jobId:row.id,sessionId:session.session_id,signal,verify:resume});
  if(row.live)result=await this.liveTurns(row,attempt,session,signal,result);
  if(this.store.jobRow(row.id).cancel_requested){this.store.endStep(step,'cancelled');this.store.transition(row.id,'cancelled',{reason:CANCELLED});return}
  if(result?.status!=='completed')throw new JobFailure(result?.status==='interrupted'?'The agent session was interrupted before finishing.':'The agent session ended with an error.');
  const reported=collectReport(this.workspace(attempt),this.artifactDir(row,attempt));
  removeInput(this.workspace(attempt));
  const base=this.store.attempt(row.id).base_sha,resultSha=await commitPending(this.workspace(attempt),row.title);
  // A check or a diagnosis changes nothing and is still a result, as long as the agent said what it found.
  if(resultSha===base&&!reported&&!String(result.text??'').trim())throw new JobFailure('The agent finished without changing the project or reporting anything.');
  this.store.updateAttempt(attempt.id,{resultSha});
  this.store.endStep(step,'done',resultSha);
  this.store.transition(row.id,'validating',{resultSha});
 }

 /** A live feedback session: after each turn the agent is given the next note, until the owner ends the session or leaves it idle. */
 async liveTurns(row,attempt,session,signal,result){
  const follow=()=>followSession({store:this.store,control:this.control,jobId:row.id,sessionId:session.session_id,signal});
  const settle=turn=>{for(const r of this.store.jobRounds(row.id))if(r.state==='sending')this.store.setRound(r.feedback_id,r.round,{state:'queued'});else if(r.state==='working'||(r.state==='queued'&&!r.input_dir))this.store.setRound(r.feedback_id,r.round,{state:turn?.status==='completed'?'done':'failed',reply:String(turn?.text??'').trim().slice(0,4000)})};
  for(let idleSince=Date.now();;){
   settle(result);
   if(result?.status!=='completed'||this.store.jobRow(row.id).cancel_requested)return result;
   const next=this.store.jobRounds(row.id).find(r=>r.state==='queued'),closed=this.store.jobRow(row.id).live_closed;
   // The closing turn was already given before a restart: what came back is the end of the session.
   if(!next&&closed===2)return result;
   if(!next&&!closed){
    // The session is closed to new notes first, and the queue is read once more: a note that was accepted is always handed over.
    if(Date.now()-idleSince>this.config.liveIdleMs){this.store.closeLive(row.id);this.store.addEvent(row.id,'live_closed',{idle:true})}
    else await delay(TURN_POLL_MS,undefined,{signal});
    continue;
   }
   if(next){
    if(!addInput(this.config.home,next.input_dir,this.workspace(attempt)))throw new JobFailure('The files of this note are no longer available.');
    // "sending" lasts only while the note is handed over: found after a restart, the note is handed over again.
    this.store.setRound(next.feedback_id,next.round,{state:'sending'});
   }else this.store.closeLive(row.id,2);
   this.store.reopenSession(session.session_id);
   await this.sendTurn(session.session_id,next?next.prompt:CLOSING_TURN+REPORT_NOTE,signal);
   if(next)this.store.setRound(next.feedback_id,next.round,{state:'working'});
   result=await follow();
   if(!next)return result;
   idleSince=Date.now();
  }
 }
 /** After an app relaunch a session has to be resumed before it takes another turn. */
 async sendTurn(sessionId,prompt,signal){
  await untilConnected(this.control,signal);
  try{await this.control.request('session.send',{sessionId,prompt})}
  catch(error){
   if(error.code!=='not_resumed')throw error.code==='not_found'?new BlockedError('The agent session is no longer known to Agent Islands.'):error;
   await this.control.request('session.resume',{sessionId});await this.control.request('session.send',{sessionId,prompt});
  }
 }

 async validate(row,attempt,project,signal){
  const step=this.store.startStep(attempt.id,'validate'),dir=this.artifactDir(row,attempt),current=this.store.attempt(row.id);
  const code=await runRecipe(project.recipes.test,this.workspace(attempt),join(dir,'checks','test.log'),{signal});
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'diff.patch'),await diff(this.workspace(attempt),current.base_sha,current.result_sha));
  const reply=this.store.events(row.id,0,100000).filter(e=>e.type==='session.result').pop()?.data?.data?.text;
  if(typeof reply==='string'&&reply.trim())writeFileSync(join(dir,'summary.md'),reply.trim()+'\n');
  const artifacts=writeManifest(dir,{job_id:jobKey(row.id),attempt:attempt.number,project_id:row.project_id,base_sha:current.base_sha,result_sha:current.result_sha,changed:current.result_sha!==current.base_sha,recipe:project.recipes.test,exit_code:code});
  this.store.endStep(step,code===0?'done':'failed',`exit ${code}`);
  if(this.store.jobRow(row.id).cancel_requested)throw Error(CANCELLED);
  transaction(this.store.db,()=>{
   this.store.saveArtifacts(attempt.id,artifacts);
   this.store.transitionRaw(row.id,code===0?'ready_for_review':'failed',{reason:code!==0?'The project tests failed.':current.result_sha===current.base_sha?NO_CHANGES:null,resultSha:current.result_sha});
  });
 }
}
