import {join,isAbsolute} from 'node:path';
import {realpathSync,lstatSync,statfsSync,readdirSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {transaction} from './db.mjs';
import {attemptDir,jobKey} from './store.mjs';
import {TERMINAL_STATES} from './states.mjs';
import {checked,gitBytes,ownership,preserve,snapshot,verify} from './workspace-backup.mjs';
import {settleUsers} from './workspace-users.mjs';

export const freeBytes=home=>{const fs=statfsSync(home);return fs.bavail*fs.bsize};
export const lowWater=20*1024**3;
export function retention(env){
 return Object.fromEntries(TERMINAL_STATES.map(state=>{
  const value=env['FACTORY_CLEANUP_'+state.toUpperCase()+'_HOURS']??(state==='ready_for_review'?'0':'24');
  if(!/^\d+(\.\d+)?$/.test(value)||Number(value)>876000)throw Error('Invalid cleanup hours for '+state);
  return [state,Number(value)*3600000];
 }));
}

function checkState(store,a){
 const row=store.jobRow(a.job_id);
 if(!TERMINAL_STATES.includes(row.state))throw Error('estado '+row.state);
 if(!a.ended_at||!Number.isFinite(Date.parse(a.ended_at))||row.attempt!==a.number)throw Error('intento no confirmado');
 if(store.lease()?.job_id===row.id)throw Error('reserva activa');
 if(row.live&&row.live_closed!==2)throw Error('sesión en vivo sin cerrar');
 const session=store.session(a.id);
 if(session&&!['completed','closed'].includes(session.state))throw Error('sesión sin cierre confirmado');
 if(store.jobRounds(row.id).some(r=>r.mode==='live'&&!['done','failed'].includes(r.state)))throw Error('ronda en curso');
 // Non-live rounds and review use the commit, not this directory. Still
 // reserve the whole predecessor chain while any dependent job is pending.
 const pending=store.get(`WITH RECURSIVE chain(id) AS (
   SELECT id FROM jobs WHERE after_job=? UNION SELECT jobs.id FROM jobs JOIN chain ON jobs.after_job=chain.id
 ) SELECT j.id FROM jobs j JOIN chain ON j.id=chain.id
 WHERE j.state NOT IN (?,?,?) OR (j.live=1 AND j.live_closed!=2) LIMIT 1`,row.id,...TERMINAL_STATES);
 if(pending)throw Error('after_job: '+jobKey(pending.id));
 if(store.get('SELECT id FROM attempts WHERE workspace=? AND id<>?',a.workspace,a.id))throw Error('carpeta compartida');
 return row;
}

function workspace(home,a){
 if(!Number.isSafeInteger(a.job_id)||a.job_id<1||!Number.isSafeInteger(a.number)||a.number<1||
    a.workspace!==jobKey(a.job_id)+'/'+attemptDir(a.number))throw Error('ruta no válida');
 return checked(home,'workspaces/'+a.workspace);
}

async function processAttempt(ctx,a,summary){
 const {home,store,projects,apply,hours,now,inspect,copy}=ctx;
 const root=workspace(home,a);
 const original=lstatSync(root,{throwIfNoEntry:false});
 if(!original){
  if(apply){
   const last=store.get("SELECT type,data FROM events WHERE job_id=? AND type IN ('cleanup.prepared','cleanup.removed') ORDER BY seq DESC LIMIT 1",a.job_id);
   if(last?.type==='cleanup.prepared'&&JSON.parse(last.data).workspace===a.workspace)
    store.addEvent(a.job_id,'cleanup.removed',{...JSON.parse(last.data),reconciled:true,freedBytes:null});
  }
  return 'sin carpeta';
 }
 if(!original.isDirectory())throw Error('no es directorio');
 const row=checkState(store,a);
 const project=projects.find(p=>p.id===row.project_id);
 if(!project)throw Error('proyecto no registrado');
 const job=jobKey(row.id),head=ownership(project.repo,root,job,row.result_sha);
 const guard=()=>{
  checkState(store,a);
  const current=lstatSync(workspace(home,a));
  if(current.dev!==original.dev||current.ino!==original.ino||ownership(project.repo,root,job,row.result_sha)!==head)throw Error('worktree modificado');
 };
 const users=await settleUsers(root,apply,guard,inspect);
 if(users.targets.length)summary.pids=users.targets;
 if(users.signals.length)store.addEvent(row.id,'cleanup.processes',{workspace:a.workspace,signals:users.signals});
 if(users.blocked.length)throw Error('en uso: '+users.blocked.map(u=>u.name+(u.pid?' '+u.pid:'')).join(', '));
 const until=Date.parse(a.ended_at)+hours[row.state];
 if(!Number.isFinite(until))throw Error('plazo inválido');
 if(now<until)return 'retener hasta '+new Date(until).toISOString();
 guard();
 const dir=checked(home,'artifacts/'+a.workspace),prior=store.artifacts(row.id);
 if(row.state==='ready_for_review'&&(!row.result_sha||!['manifest.json','diff.patch'].every(path=>prior.some(r=>r.path===path))))throw Error('resultado o artefactos incompletos');
 verify(dir,prior);
 const base=prior.some(r=>r.path==='diff.patch')?null:a.base_sha;
 const snap=snapshot(root,head,project,base);
 summary.files=snap.meta.files.length;
 summary.patches=snap.meta.patches.length;
 summary.dirty=snap.dirty;
 if(!apply)return 'retiraría';
 const before=freeBytes(home);
 const saved=summary.patches||summary.files?preserve(home,a.workspace,root,snap,prior,copy):[];
 const detail={workspace:a.workspace,head,force:snap.dirty,saved:saved.map(r=>r.path),preserved:prior.length};
 transaction(store.db,()=>{
  store.saveArtifacts(a.id,saved);
  store.addEventRaw(row.id,'cleanup.prepared',detail);
 });
 // No fallback to rm. Re-read all inputs after the copy, even on retry.
 guard();
 verify(checked(home,'artifacts/'+a.workspace),[...prior,...saved]);
 if(!isDeepStrictEqual(snapshot(root,head,project,base).meta,snap.meta))throw Error('cambios durante la copia');
 const final=await settleUsers(root,false,guard,inspect);
 if(final.blocked.length||final.targets.length)throw Error('nuevos procesos en la carpeta');
 guard();
 gitBytes(project.repo,'worktree','remove',...(snap.dirty?['--force']:[]),'--',root);
 const freedBytes=Math.max(0,freeBytes(home)-before);
 store.addEvent(row.id,'cleanup.removed',{...detail,freedBytes});
 return 'retirado';
}

export async function sweep({home,store,projects,apply=false,hours=retention({}),now=Date.now(),only,inspect,copy}){
 if(!home||!isAbsolute(home)||lstatSync(home).isSymbolicLink())throw Error('Unsafe factory home');
 home=realpathSync(home);
 const base=checked(home,'workspaces');
 const results=[],known=new Set();
 const rows=store.all('SELECT j.id AS owner,j.state,a.* FROM jobs j LEFT JOIN attempts a ON a.job_id=j.id'+(only?' WHERE j.id=?':'')+' ORDER BY j.id DESC,a.number DESC',...only?[only]:[]);
 for(const a of rows){
  const summary={job:jobKey(a.owner),attempt:a.number,state:a.state};
  if(a.workspace)known.add(a.workspace);
  try{
   summary.reason=a.id?await processAttempt({home,store,projects,apply:apply===true,hours,now,inspect,copy},a,summary):'sin intento';
  }catch(error){
   summary.reason=String(error.message).split('\n')[0].slice(0,300);
   if(apply===true&&TERMINAL_STATES.includes(a.state)){
    try{store.addEvent(a.owner,'cleanup.skipped',{attempt:a.number,reason:summary.reason})}
    catch(e){summary.eventError=e.message}
   }
  }
  results.push(summary);
 }
 if(!only)for(const job of readdirSync(base,{withFileTypes:true})){
  if(!job.isDirectory()||!/^JOB-[1-9]\d*$/.test(job.name)){
   results.push({job:job.name,reason:'fuera de alcance'});continue;
  }
  for(const child of readdirSync(join(base,job.name))){
   const path=job.name+'/'+child;
   if(!known.has(path))results.push({job:path,reason:'sin registro de intento'});
  }
 }
 return results;
}
