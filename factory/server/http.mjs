import {createServer} from 'node:http';
import {createHash,timingSafeEqual} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {parseJobKey,attemptDir} from './store.mjs';
import {validateJobBody} from './validate.mjs';
import {isSafeArtifactPath} from './artifacts.mjs';
import {TERMINAL_STATES,ACTIVE_STATES} from './states.mjs';
import {readUsage,budget,claudeWindows} from '../night/usage.mjs';
import {mergeResult,ReviewError} from './review.mjs';
import {addProject,removeProject,publicProject,ProjectError} from './projects.mjs';

const MAX_BODY=64*1024;
const digest=value=>createHash('sha256').update(String(value)).digest();
const authorized=(header,token)=>{const m=/^Bearer (\S+)$/.exec(header||'');return Boolean(m)&&timingSafeEqual(digest(m[1]),digest(token))};
class HttpError extends Error{constructor(status,code,message){super(message);Object.assign(this,{status,code})}}
const reply=(res,status,body)=>{res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});res.end(JSON.stringify(body))};
const afterParam=url=>{const raw=url.searchParams.get('after')??'0';if(!/^\d{1,15}$/.test(raw))throw new HttpError(400,'invalid_request','after must be a non-negative integer.');return Number(raw)};

async function readJson(req){
 const chunks=[];let size=0;
 for await(const chunk of req){size+=chunk.length;if(size>MAX_BODY)throw new HttpError(413,'too_large','The request body is too large.');chunks.push(chunk)}
 try{return JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{throw new HttpError(400,'invalid_json','The request body is not valid JSON.')}
}

export function createApi({store,runner,control,config,projects,principals=()=>[]}){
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
