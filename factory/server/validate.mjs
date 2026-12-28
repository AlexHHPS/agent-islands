import {HARNESSES,isProfile} from './config.mjs';

const MAX_TEXT=20000;
const isText=(value,max=200)=>typeof value==='string'&&value.trim().length>0&&value.length<=max;
const bad=message=>({error:{code:'invalid_request',message}});

/** Who runs a job of a project: the harness and profile asked for, or the project's own, checked against what the app can run now. */
export function resolveExecution(project,execution,{harnesses,profiles=[]}){
 // A job that names no implementer runs on the project's own, or on Claude Code.
 const implementer=execution?.implementer??project.implementer??'claude-code';
 if(!HARNESSES.includes(implementer))return bad(`execution.implementer must be one of ${HARNESSES.join(', ')}.`);
 if(!project.harnesses.includes(implementer))return bad(`The project does not allow the ${implementer} harness.`);
 if(harnesses[implementer]!=='available')return bad(`The ${implementer} harness is not available in Agent Islands right now.`);
 const requested=execution?.profile??null;
 if(requested!==null&&!isProfile(requested))return bad('execution.profile must be a profile id such as claude-work.');
 // A project default names one harness's profile; a job on another harness runs on that harness's own default, or without one.
 const fallback=project.harnessProfiles?.[implementer]??project.profile??null,elsewhere=fallback!==null&&profiles.some(p=>p.id===fallback&&p.harness!==implementer);
 const profile=requested??(elsewhere?null:fallback);
 if(profile!==null){
  if(project.profiles&&!project.profiles.includes(profile))return bad(`The project does not allow the ${profile} profile.`);
  if(!profiles.some(p=>p.id===profile&&p.harness===implementer))return bad(`The ${profile} profile is not available for ${implementer} in Agent Islands right now.`);
 }
 return {implementer,profile};
}

/** Validates a POST /v1/jobs body against the registry and the app's harness and profile health; paths always come from the registry. */
export function validateJobBody(body,{projects,harnesses,profiles=[],hasPrincipal}){
 if(!body||typeof body!=='object'||Array.isArray(body))return bad('The request body must be a JSON object.');
 const {project_id,title,prompt,base_commit=null,execution,source,idempotency_key}=body;
 if(!isText(project_id))return bad('project_id is required.');
 const project=projects.find(p=>p.id===project_id);
 if(!project)return bad('The project is not registered.');
 if(!isText(title))return bad('title is required (up to 200 characters).');
 if(!isText(prompt,MAX_TEXT))return bad(`prompt is required (up to ${MAX_TEXT} characters).`);
 if(base_commit!==null&&!(typeof base_commit==='string'&&/^[0-9a-f]{7,40}$/i.test(base_commit)))return bad('base_commit must be a commit hash or null.');
 const who=resolveExecution(project,execution,{harnesses,profiles});
 if(who.error)return who;
 const {implementer,profile}=who;
 if(!isText(source?.channel,40)||!isText(source.source_message_id)||!isText(source.principal))return bad('source.channel, source.source_message_id and source.principal are required.');
 if(!hasPrincipal(source.principal))return bad('The principal is not registered.');
 if(!isText(idempotency_key))return bad('idempotency_key is required.');
 return {value:{project_id,title,prompt,base_commit,execution:{implementer,profile},source:{channel:source.channel,source_message_id:source.source_message_id,principal:source.principal},idempotency_key}};
}
