import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createWriteStream,mkdirSync,readFileSync,writeFileSync,readdirSync,existsSync,lstatSync,statSync,copyFileSync,rmSync} from 'node:fs';
import {join,relative,dirname,isAbsolute,sep} from 'node:path';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';

const RECIPE_TIMEOUT_MS=15*60*1000,KILL_GRACE_MS=3000,PIPE_DRAIN_MS=2000;
// Agent and provider credentials never reach project code run by a recipe.
const recipeEnvironment=()=>Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^(?:ANTHROPIC_|OPENAI_|CLAUDE_CODE_|FACTORY_|TELEGRAM_)/.test(k)&&!['CLAUDE_CONFIG_DIR','CLAUDECODE','CODEX_HOME'].includes(k)));

export function recipeCommand(recipe){
 const [command,...args]=recipe.trim().split(/\s+/);
 return [command==='node'?process.execPath:command,args];
}

/** Runs a registry recipe without a shell; its output goes to logFile. Resolves the exit code. */
export async function runRecipe(recipe,cwd,logFile,{signal,timeout=RECIPE_TIMEOUT_MS}={}){
 mkdirSync(dirname(logFile),{recursive:true});
 const log=createWriteStream(logFile),[command,args]=recipeCommand(recipe);
 log.write(`$ ${recipe}\n`);
 signal?.throwIfAborted();
 // Own process group, so stopping the recipe also stops the test processes it spawned.
 const child=spawn(command,args,{cwd,env:recipeEnvironment(),stdio:['ignore','pipe','pipe'],detached:true});
 const kill=name=>{try{process.kill(-child.pid,name)}catch(error){if(error.code!=='ESRCH'&&error.code!=='EPERM')throw error}};
 let killTimer,stopRequested=false;
 // A recipe that ignores SIGTERM is killed, so it cannot hold the single job lease.
 const stop=()=>{stopRequested=true;kill('SIGTERM');killTimer??=setTimeout(()=>kill('SIGKILL'),KILL_GRACE_MS)};
 const timer=setTimeout(stop,timeout);signal?.addEventListener('abort',stop,{once:true});
 child.stdout.pipe(log,{end:false});child.stderr.pipe(log,{end:false});
 // Registered before waiting for exit: Node can emit close in the same tick as exit.
 const closed=once(child,'close').then(()=>true,()=>true);
 try{
  const [code,signalName]=await Promise.race([once(child,'exit'),once(child,'error').then(([error])=>{throw error})]);
  // A helper the recipe left behind may keep the pipes open; validation stops waiting for it after a short drain.
  const drained=await Promise.race([closed,delay(PIPE_DRAIN_MS,false,{ref:false})]);
  // A stopped recipe may leave helpers that ignore SIGTERM; none may outlive the job lease.
  if(!drained||stopRequested){kill('SIGKILL');child.stdout.destroy();child.stderr.destroy()}
  log.write(`\n[exit ${code??signalName}]\n`);
  signal?.throwIfAborted();
  return code??1;
 }finally{clearTimeout(timer);clearTimeout(killTimer);signal?.removeEventListener('abort',stop);log.end();await once(log,'finish')}
}

export const REPORT_DIR='.factory-report';
const REPORT_FILE=/^\w[\w .-]{0,80}\.(?:md|txt|json|png|jpe?g|webp|gif)$/i,REPORT_MAX_FILES=20,REPORT_MAX_BYTES=5*1024*1024;
/** Moves the report an agent left for the owner out of the workspace into the job's artifacts, so it is never committed. Returns how many files were kept. */
export function collectReport(workspace,dir){
 const from=join(workspace,REPORT_DIR);
 if(!existsSync(from))return 0;
 let kept=0;
 {
  // Only plain files with a known type and a bounded size: a link or a folder is left out.
  if(lstatSync(from).isDirectory())for(const entry of readdirSync(from,{withFileTypes:true})){
   if(kept>=REPORT_MAX_FILES||!entry.isFile()||!REPORT_FILE.test(entry.name)||statSync(join(from,entry.name)).size>REPORT_MAX_BYTES)continue;
   mkdirSync(join(dir,'report'),{recursive:true});
   const source=join(from,entry.name),target=join(dir,'report',entry.name);
   copyFileSync(source,target);
   if(sha256(source)!==sha256(target))throw Error('Report verification failed');
   kept++;
  }
 }
 rmSync(from,{recursive:true,force:true});
 return kept;
}

const sha256=file=>createHash('sha256').update(readFileSync(file)).digest('hex');
const filesUnder=dir=>readdirSync(dir,{withFileTypes:true,recursive:true}).filter(e=>e.isFile()).map(e=>join(e.parentPath,e.name));

/** Writes manifest.json describing every artifact in dir; returns the rows to store, the manifest included. */
export function writeManifest(dir,meta){
 const artifacts=filesUnder(dir).map(file=>relative(dir,file).split(sep).join('/')).filter(path=>path!=='manifest.json').sort()
  .map(path=>({path,sha256:sha256(join(dir,path)),bytes:readFileSync(join(dir,path)).length}));
 const manifest=join(dir,'manifest.json');
 writeFileSync(manifest,JSON.stringify({...meta,artifacts},null,1)+'\n');
 return [...artifacts,{path:'manifest.json',sha256:sha256(manifest),bytes:readFileSync(manifest).length}];
}

export const isSafeArtifactPath=path=>typeof path==='string'&&path.length>0&&!isAbsolute(path)&&!path.includes('\\')&&!path.split('/').some(part=>part==='..'||part==='');
