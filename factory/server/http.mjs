import {createServer} from 'node:http';
import {createHash,timingSafeEqual} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {parseJobKey,attemptDir} from './store.mjs';
import {validateJobBody,resolveExecution} from './validate.mjs';
import {isSafeArtifactPath} from './artifacts.mjs';
import {TERMINAL_STATES,ACTIVE_STATES} from './states.mjs';
import {readUsage,budget,claudeWindows} from '../night/usage.mjs';
import {mergeResult,ReviewError} from './review.mjs';
import {addProject,removeProject,publicProject,ProjectError} from './projects.mjs';
import {readFeedback,stageFeedback,dropInput,feedbackJob,turnPrompt,FeedbackError,PLATFORMS} from './feedback.mjs';
import {randomUUID} from 'node:crypto';

const MAX_BODY=64*1024;
const digest=value=>createHash('sha256').update(String(value)).digest();
const authorized=(header,token)=>{const m=/^Bearer (\S+)$/.exec(header||'');return Boolean(m)&&timingSafeEqual(digest(m[1]),digest(token))};
class HttpError extends Error{constructor(status,code,message){super(message);Object.assign(this,{status,code})}}
const invalid=message=>({error:{code:'invalid_request',message}});
const reply=(res,status,body)=>{res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});res.end(JSON.stringify(body))};
const afterParam=url=>{const raw=url.searchParams.get('after')??'0';if(!/^\d{1,15}$/.test(raw))throw new HttpError(400,'invalid_request','after must be a non-negative integer.');return Number(raw)};

async function readJson(req){
 const chunks=[];let size=0;
 for await(const chunk of req){size+=chunk.length;if(size>MAX_BODY)throw new HttpError(413,'too_large','The request body is too large.');chunks.push(chunk)}
 try{return JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{throw new HttpError(400,'invalid_json','The request body is not valid JSON.')}
}

export function createApi({store,runner,control,config,projects,principals=()=>[]}){
 // A round sent by rounds is as far as its job; a live round is as far as its turn, unless the job ended without it.
 const feedbackProgress=id=>{
  const rounds=store.rounds(id);if(!rounds.length)throw new HttpError(404,'not_found','Nothing was sent for this feedback session.');
  return {feedback_id:id,mode:rounds[0].mode,rounds:rounds.map(r=>{
   const job=store.job(r.job_id),ended=['failed','cancelled','blocked'].includes(job.state)?job.state:null;
   const first=r.mode==='live'&&r.state==='queued'&&!r.input_dir&&job.state==='implementing';
   const state=r.mode==='live'?(r.state==='done'?'done':ended||(first?'working':r.state)):job.state==='queued'?'queued':ACTIVE_STATES.includes(job.state)?'working':job.state==='ready_for_review'?'done':job.state;
   return {round:r.round,notes:JSON.parse(r.notes),state,reply:r.reply??null,job:{id:job.id,state:job.state,changed:job.changed,review:job.review}};
  })};
 };
 const jobOr404=key=>{const id=parseJobKey(key),row=id&&store.jobRow(id);if(!row)throw new HttpError(404,'not_found','The job does not exist.');return row};
 const routes=[
  ['GET',/^\/v1\/health$/,()=>[200,{api:'ok',db:store.get('SELECT 1 AS ok').ok===1?'ok':'error',daemon_connected:control.connected,version:control.connected&&control.health?.version||config.version,harnesses:control.harnesses,profiles:control.profiles}]],
  ['GET',/^\/v1\/projects$/,()=>[200,{projects:projects().map(publicProject)}]],
  // The owner registers a repository of this machine as a project, or forgets one. Neither touches the repository.
  ['POST',/^\/v1\/projects$/,async req=>{
   try{const project=addProject(config.projectsFile,await readJson(req));store.syncProjects(projects(),principals());return [201,{project:publicProject(project)}]}
   catch(error){if(error instanceof ProjectError)throw new HttpError(400,'invalid_project',error.message);throw error}
  }],
  ['DELETE',/^\/v1\/projects\/([^/]+)$/,(req,url,[key])=>{
   const id=decodeURIComponent(key);
   if(!projects().some(p=>p.id===id))throw new HttpError(404,'not_found','The project does not exist.');
   if(store.jobs().some(j=>j.project_id===id&&!TERMINAL_STATES.includes(j.state)))throw new HttpError(409,'project_busy','The project has jobs that have not finished.');
   removeProject(config.projectsFile,id);
   return [200,{ok:true}];
  }],
  // What a planner needs before it starts work: which agents can run, the usage each account has left, and how busy the factory is.
  ['GET',/^\/v1\/capacity$/,()=>{
   const codex=control.profiles.filter(p=>p.harness==='codex').map(p=>p.id),jobs=store.jobs();
   const iso=ms=>ms?new Date(ms).toISOString():null;
   const row=(harness,profile,u)=>({harness,profile,left_percent:u.leftPercent,resets_at:iso(u.resetsAt),windows:u.windows.map(w=>({window:w.window,left_percent:w.leftPercent,resets_at:iso(w.resetsAt)})),as_of:iso(u.asOf)});
   // Codex keeps its usage on disk; Claude Code reports it during a job, so its figures are as old as its last job.
   const usage=[...(codex.length?codex:[null]).map(profile=>row('codex',profile,readUsage('codex',profile))),
    ...store.lastUsageLimits('claude-code').map(r=>row('claude-code',r.profile,budget(claudeWindows(r.windows),Date.parse(r.ts)||null)))];
   return [200,{harnesses:control.harnesses,usage,jobs:{active:jobs.filter(j=>ACTIVE_STATES.includes(j.state)).length,queued:jobs.filter(j=>j.state==='queued').length}}];
  }],
  ['POST',/^\/v1\/jobs$/,async req=>{
   const registered=projects(),named=principals();store.syncProjects(registered,named);
   const checked=validateJobBody(await readJson(req),{projects:registered,harnesses:control.harnesses,profiles:control.profiles,hasPrincipal:id=>(id==='owner'||named.includes(id))&&store.hasPrincipal(id)});
   if(checked.error)return [400,checked];
   const {job,created}=store.createJob(checked.value);
   if(created)setImmediate(()=>runner.tick());
   return [created?201:200,{job}];
  }],
  // The owner's feedback session becomes a job: its notes are the prompt and its images go into the job's workspace.
  ['POST',/^\/v1\/feedback$/,async req=>{
   const body=await readJson(req),registered=projects(),named=principals();store.syncProjects(registered,named);
   if(!body||typeof body!=='object'||Array.isArray(body))return [400,invalid('The request body must be a JSON object.')];
   // A session someone asked for answers to whoever asked; one the owner started is the owner's own.
   const asked=body.session_id===undefined||body.session_id===null?null:store.feedbackSessionRow(String(body.session_id));
   if(body.session_id!==undefined&&body.session_id!==null){
    if(!asked)return [404,{error:{code:'not_found',message:'The feedback session does not exist.'}}];
    if(asked.project_id!==body.project_id)return [400,invalid('The feedback session belongs to another project.')];
   }
   let feedback;
   try{feedback=readFeedback(config.feedbackRoot,body.dir)}catch(error){if(error instanceof FeedbackError)return [400,invalid(error.message)];throw error}
   const mode=body.mode??'rounds';
   if(!['rounds','live'].includes(mode))return [400,invalid('mode must be rounds or live.')];
   // Sending again after a lost answer finds the round that was already taken.
   const before=store.rounds(feedback.id),known=before.find(r=>r.round===feedback.round);
   if(known)return [200,{job:store.job(known.job_id),notes:feedback.notes.length,round:known.round,taken:JSON.parse(known.notes)}];
   // A requested session is sent once; the same session may go on sending rounds.
   if(asked&&asked.state!=='open'&&!(asked.state==='sent'&&before.length))return [409,{error:{code:'invalid_state',message:'The feedback session is already '+asked.state+'.'}}];
   const notes=feedback.notes.map(n=>n.n);
   // Live: every later note is a turn of the session's one job, which the runner hands to its agent.
   // Once that job has ended (closed, idle, failed or cancelled) the next note starts a new one from the last result.
   const last=before.at(-1),job=last?.mode==='live'?store.jobRow(last.job_id):null;
   if(job&&!(job.live_closed||TERMINAL_STATES.includes(job.state)||job.state==='blocked'||job.cancel_requested)){
    if(mode!=='live')return [409,{error:{code:'invalid_state',message:'This feedback session is live; its notes go to '+store.job(job.id).id+'.'}}];
    store.addRound({feedback_id:feedback.id,round:feedback.round,job_id:job.id,mode:'live',state:'queued',prompt:turnPrompt(feedback),input_dir:stageFeedback(config.home,feedback),notes});
    return [201,{job:store.job(job.id),notes:feedback.notes.length,round:feedback.round,taken:notes}];
   }
   const source=asked?{channel:asked.channel,source_message_id:asked.source_message_id,principal:asked.principal}:{channel:'local',source_message_id:'feedback-'+feedback.id,principal:'owner'};
   const previous=before.at(-1);
   const checked=validateJobBody({project_id:body.project_id,...feedbackJob(feedback,body.title,mode),base_commit:null,execution:body.execution,source,idempotency_key:'feedback-'+feedback.id+(feedback.round>1?'-r'+feedback.round:'')},{projects:registered,harnesses:control.harnesses,profiles:control.profiles,hasPrincipal:id=>(id==='owner'||named.includes(id))&&store.hasPrincipal(id)});
   if(checked.error)return [400,checked];
   // The files are in place before the job exists: the runner may claim it at once.
   const input=stageFeedback(config.home,feedback);
   let outcome;
   try{outcome=store.createJob({...checked.value,input_dir:input,live:mode==='live',after_job:previous?.job_id??null})}catch(error){dropInput(config.home,input);throw error}
   if(!outcome.created)dropInput(config.home,input);
   else{
    store.addRound({feedback_id:feedback.id,round:feedback.round,job_id:parseJobKey(outcome.job.id),mode,state:'queued',prompt:'',notes});
    if(asked)store.closeFeedbackSession(asked.id,'sent',parseJobKey(outcome.job.id));setImmediate(()=>runner.tick());
   }
   return [outcome.created?201:200,{job:outcome.job,notes:feedback.notes.length,round:feedback.round,taken:notes}];
  }],
  // Where a feedback session's rounds stand: the job behind each, and what a live session's agent answered to each note.
  ['GET',/^\/v1\/feedback\/([0-9a-f-]{36})$/,(req,url,[id])=>[200,feedbackProgress(id)]],
  // The owner ended a live session: its agent finishes, writes the report and the job goes on to its checks.
  ['POST',/^\/v1\/feedback\/([0-9a-f-]{36})\/finish$/,(req,url,[id])=>{
   const live=store.rounds(id).findLast(r=>r.mode==='live');
   if(live&&!store.jobRow(live.job_id).live_closed){store.closeLive(live.job_id);store.addEvent(live.job_id,'live_closed',{idle:false})}
   return [200,feedbackProgress(id)];
  }],
  // Someone the owner trusts asks for a feedback session: Agent Islands opens it on this Mac and the owner does the rest.
  ['POST',/^\/v1\/feedback-sessions$/,async req=>{
   const body=await readJson(req),registered=projects(),named=principals();store.syncProjects(registered,named);
   if(!body||typeof body!=='object'||Array.isArray(body))return [400,invalid('The request body must be a JSON object.')];
   const project=registered.find(p=>p.id===body.project_id),short=(value,max)=>value===undefined||value===null||typeof value==='string'&&value.length<=max&&!/[\u0000-\u001f]/.test(value);
   if(!project)return [400,invalid('The project is not registered.')];
   if(!PLATFORMS.includes(body.platform))return [400,invalid('platform must be one of '+PLATFORMS.join(', ')+'.')];
   if(!short(body.url,2000)||!short(body.device,120)||!short(body.app,200))return [400,invalid('url, device and app must be short texts.')];
   if(body.url&&!(body.platform==='web'?/^https?:\/\/[^\s]+$/i:/^[a-z][a-z0-9+.-]*:\/\/[^\s]+$/i).test(body.url))return [400,invalid('url must be an address the platform can open.')];
   if(body.platform==='web'&&!body.url)return [400,invalid('A web feedback session needs a url.')];
   if(body.mode!==undefined&&body.mode!==null&&!['rounds','live'].includes(body.mode))return [400,invalid('mode must be rounds or live.')];
   const s=body.source,text=(value,max)=>typeof value==='string'&&value.trim().length>0&&value.length<=max;
   if(!text(s?.channel,40)||!text(s.source_message_id,200)||!text(s.principal,200))return [400,invalid('source.channel, source.source_message_id and source.principal are required.')];
   if(!((s.principal==='owner'||named.includes(s.principal))&&store.hasPrincipal(s.principal)))return [400,invalid('The principal is not registered.')];
   if(!control.connected)throw new HttpError(409,'app_unavailable','Agent Islands is not open on this Mac, so nobody can start the session.');
   // Whoever asks may say who should do the work; the owner sees it chosen in the window and can change it.
   let who={};
   if(body.execution!==undefined&&body.execution!==null){
    if(typeof body.execution!=='object'||Array.isArray(body.execution))return [400,invalid('execution must be an object.')];
    const resolved=resolveExecution(project,body.execution,{harnesses:control.harnesses,profiles:control.profiles});
    if(resolved.error)return [400,resolved];
    who={implementer:resolved.implementer,...(resolved.profile?{profile:resolved.profile}:{})};
   }
   const id=randomUUID(),target={url:body.url||null,device:body.device||null,app:body.app||null};
   try{await control.request('feedback.open',{requestId:id,projectId:project.id,projectName:project.name,platform:body.platform,...target,...(body.mode?{mode:body.mode}:{}),...who},10000)}
   catch(error){throw new HttpError(409,'app_unavailable','Agent Islands could not open the feedback session: '+String(error.message).slice(0,200))}
   return [201,{session:store.createFeedbackSession({id,project_id:project.id,platform:body.platform,target,source:{channel:s.channel,source_message_id:s.source_message_id,principal:s.principal}})}];
  }],
  ['GET',/^\/v1\/feedback-sessions\/([0-9a-f-]{36})$/,(req,url,[id])=>{
   const session=store.feedbackSession(id);if(!session)throw new HttpError(404,'not_found','The feedback session does not exist.');
   return [200,{session}];
  }],
  // The owner closed a requested session without sending anything.
  ['POST',/^\/v1\/feedback-sessions\/([0-9a-f-]{36})\/close$/,(req,url,[id])=>{
   if(!store.feedbackSessionRow(id))throw new HttpError(404,'not_found','The feedback session does not exist.');
   return [200,{session:store.closeFeedbackSession(id,'closed')}];
  }],
  ['GET',/^\/v1\/jobs$/,()=>[200,{jobs:store.jobs()}]],
  ['GET',/^\/v1\/jobs\/([^/]+)$/,(req,url,[key])=>[200,{job:store.job(jobOr404(key).id)}]],
  ['GET',/^\/v1\/jobs\/([^/]+)\/events$/,(req,url,[key])=>[200,{events:store.events(jobOr404(key).id,afterParam(url))}]],
  ['POST',/^\/v1\/jobs\/([^/]+)\/cancel$/,async(req,url,[key])=>{
   const row=jobOr404(key);
   if(TERMINAL_STATES.includes(row.state))throw new HttpError(409,'invalid_state','The job has already finished.');
   return [200,{job:await runner.cancel(row.id)}];
  }],
  // The owner's decision on a finished job. Accepting merges its commits into the project on this machine; nothing is pushed.
  ['POST',/^\/v1\/jobs\/([^/]+)\/(accept|dismiss)$/,async(req,url,[key,decision])=>{
   const row=jobOr404(key);
   if(row.state!=='ready_for_review')throw new HttpError(409,'invalid_state','Only a job that is ready for review can be accepted or dismissed.');
   if(row.review)throw new HttpError(409,'already_reviewed',`The job was already ${row.review}.`);
   let outcome={merged:false,branch:null};
   if(decision==='accept'){
    const project=projects().find(p=>p.id===row.project_id);
    if(!project)throw new HttpError(409,'not_merged','The project is no longer registered.');
    try{outcome=await mergeResult(project,store.job(row.id))}
    catch(error){if(error instanceof ReviewError)throw new HttpError(409,'not_merged',error.message);throw error}
   }
   return [200,{job:store.review(row.id,decision==='accept'?'accepted':'dismissed',outcome),...outcome}];
  }],
  ['GET',/^\/v1\/jobs\/([^/]+)\/artifacts$/,(req,url,[key])=>{
   const row=jobOr404(key),path=url.searchParams.get('path');
   if(path===null)return [200,{artifacts:store.artifacts(row.id)}];
   if(!isSafeArtifactPath(path))throw new HttpError(400,'invalid_path','The artifact path must be relative and stay inside the job.');
   if(!store.artifacts(row.id).some(a=>a.path===path))throw new HttpError(404,'not_found','The artifact does not exist.');
   return [200,readFileSync(join(config.home,'artifacts',key,attemptDir(row.attempt),path))];
  }],
  ['GET',/^\/v1\/notifications$/,(req,url)=>[200,{notifications:store.notifications(afterParam(url))}]],
  ['POST',/^\/v1\/notifications\/(\d{1,15})\/ack$/,(req,url,[id])=>{
   if(!store.ackNotification(Number(id)))throw new HttpError(404,'not_found','The notification does not exist.');
   return [200,{ok:true}];
  }],
 ];
 return createServer(async(req,res)=>{
  try{
   if(!authorized(req.headers.authorization,config.token))throw new HttpError(401,'unauthorized','A valid bearer token is required.');
   // URL parsing would silently collapse dot segments, so traversal attempts are rejected before it.
   if(/(?:^|\/)(?:\.|%2e){2}(?:\/|$)/i.test(req.url.split('?')[0]))throw new HttpError(400,'invalid_path','The path must not contain parent segments.');
   const url=new URL(req.url,'http://127.0.0.1');
   const matches=routes.map(([method,pattern,handler])=>[method,pattern.exec(url.pathname),handler]).filter(([,m])=>m);
   if(!matches.length)throw new HttpError(404,'not_found','Unknown endpoint.');
   const match=matches.find(([method])=>method===req.method);
   if(!match)throw new HttpError(405,'method_not_allowed','Method not allowed.');
   const [status,body]=await match[2](req,url,match[1].slice(1));
   if(Buffer.isBuffer(body)){res.writeHead(status,{'content-type':'application/octet-stream','cache-control':'no-store'});res.end(body)}
   else reply(res,status,body);
  }catch(error){
   if(error instanceof HttpError)return reply(res,error.status,{error:{code:error.code,message:error.message}});
   console.error(error);
   reply(res,500,{error:{code:'internal',message:'The factory could not complete the request.'}});
  }
 });
}
