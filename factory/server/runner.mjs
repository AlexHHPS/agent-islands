import {join} from 'node:path';
import {transaction} from './db.mjs';
import {jobKey,attemptDir} from './store.mjs';
import {addWorktree,commitPending,resolveCommit,diff} from './git.mjs';
import {runRecipe,writeManifest} from './artifacts.mjs';
import {writeFileSync,mkdirSync} from 'node:fs';
import {followSession,untilConnected,BlockedError} from './session-follow.mjs';

const HEARTBEAT_MS=5000,INTERRUPT_TIMEOUT_MS=15000;
class JobFailure extends Error{}
const CANCELLED='The job was cancelled on request.';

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
  if(row.state==='queued')return this.store.transition(jobId,'cancelled',{reason:CANCELLED});
  this.store.setCancelRequested(jobId);
  this.store.addEvent(jobId,'cancel_requested',{state:row.state});
  const attempt=this.store.attempt(jobId),session=attempt&&this.store.session(attempt.id);
  if(session&&session.state!=='completed'&&['implementing','blocked'].includes(row.state)&&!await this.interruptSession(jobId,session))return this.store.job(jobId);
  if(this.active?.jobId===jobId){this.abort.abort(Error(CANCELLED));await this.active.done}
  if(!['ready_for_review','failed','cancelled'].includes(this.store.jobRow(jobId).state))this.store.transition(jobId,'cancelled',{reason:CANCELLED});
  return this.store.job(jobId);
 }

 /** True once Islands confirms the harness process ended; otherwise records cancel_pending. */
 async interruptSession(jobId,session){
  try{await this.control.request('session.interrupt',{sessionId:session.session_id},INTERRUPT_TIMEOUT_MS)}
  catch(error){
   // Islands answers not_found or not_running only when no harness process is left; anything else may leave it running.
   if(!['not_found','not_running'].includes(error.code)){this.store.addEvent(jobId,'cancel_pending',{reason:error.message});return false}
  }
  this.store.addEvent(jobId,'interrupt_confirmed',{sessionId:session.session_id});
  return true;
 }

 tick(){
  if(!this.ready||this.active)return;
  const row=this.store.claimNextJob(process.pid);
  if(row)this.run(row.id);
 }
 run(jobId,resume=false){
  this.abort=new AbortController();
  this.active={jobId,done:this.drive(jobId,this.abort.signal,resume).finally(()=>{this.active=null;this.abort=null;setImmediate(()=>this.tick())})};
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
   if(row.cancel_requested)this.store.transition(jobId,'cancelled',{reason:CANCELLED});
   else if(error instanceof BlockedError)this.store.transition(jobId,'blocked',{reason:error.message});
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
  const sha=await resolveCommit(project.repo,row.base_commit||project.default_branch||'HEAD');
  await addWorktree(project.repo,this.workspace(attempt),`job/${jobKey(row.id)}`,sha,{signal});
  this.store.updateAttempt(attempt.id,{baseSha:sha});
  this.store.endStep(step,'done',sha);
 }

 async implement(row,attempt,project,signal,resume){
  const step=this.store.startStep(attempt.id,resume?'implement-resume':'implement');
  let session=this.store.session(attempt.id);
  if(!session){
   await untilConnected(this.control,signal);
   // A restart between session.start and saving its id must adopt the app's session instead of opening a second one.
   const started=(resume&&(await this.control.request('session.list')).sessions?.find(s=>s.jobId===jobKey(row.id)))||await this.control.request('session.start',{jobId:jobKey(row.id),projectRoot:this.workspace(attempt),harness:row.implementer,prompt:row.prompt,allowedTools:project.allowedTools});
   this.store.saveSession(attempt.id,{sessionId:started.sessionId,harness:row.implementer,providerSessionId:started.providerSessionId,state:started.state});
   session=this.store.session(attempt.id);
   // A cancel that arrived while session.start was in flight found no session to interrupt.
   if(this.store.jobRow(row.id).cancel_requested){
    if(await this.interruptSession(row.id,session))throw Error(CANCELLED);
    signal=undefined;
   }
  }
  const result=await followSession({store:this.store,control:this.control,jobId:row.id,sessionId:session.session_id,signal,verify:resume});
  if(this.store.jobRow(row.id).cancel_requested){this.store.endStep(step,'cancelled');this.store.transition(row.id,'cancelled',{reason:CANCELLED});return}
  if(result?.status!=='completed')throw new JobFailure(result?.status==='interrupted'?'The agent session was interrupted before finishing.':'The agent session ended with an error.');
  const base=this.store.attempt(row.id).base_sha,resultSha=await commitPending(this.workspace(attempt),row.title);
  if(resultSha===base)throw new JobFailure('The agent finished without changing the project.');
  this.store.updateAttempt(attempt.id,{resultSha});
  this.store.endStep(step,'done',resultSha);
  this.store.transition(row.id,'validating',{resultSha});
 }

 async validate(row,attempt,project,signal){
  const step=this.store.startStep(attempt.id,'validate'),dir=this.artifactDir(row,attempt),current=this.store.attempt(row.id);
  const code=await runRecipe(project.recipes.test,this.workspace(attempt),join(dir,'checks','test.log'),{signal});
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'diff.patch'),await diff(this.workspace(attempt),current.base_sha,current.result_sha));
  const artifacts=writeManifest(dir,{job_id:jobKey(row.id),attempt:attempt.number,project_id:row.project_id,base_sha:current.base_sha,result_sha:current.result_sha,recipe:project.recipes.test,exit_code:code});
  this.store.endStep(step,code===0?'done':'failed',`exit ${code}`);
  if(this.store.jobRow(row.id).cancel_requested)throw Error(CANCELLED);
  transaction(this.store.db,()=>{
   this.store.saveArtifacts(attempt.id,artifacts);
   this.store.transitionRaw(row.id,code===0?'ready_for_review':'failed',{reason:code===0?null:'The project tests failed.',resultSha:current.result_sha});
  });
 }
}
