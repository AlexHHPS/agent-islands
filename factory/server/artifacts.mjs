import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createWriteStream,mkdirSync,readFileSync,writeFileSync,readdirSync} from 'node:fs';
import {join,relative,dirname,isAbsolute,sep} from 'node:path';
import {once} from 'node:events';

const RECIPE_TIMEOUT_MS=15*60*1000;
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
 const stop=()=>{try{process.kill(-child.pid,'SIGTERM')}catch(error){if(error.code!=='ESRCH')throw error}};
 const timer=setTimeout(stop,timeout);signal?.addEventListener('abort',stop,{once:true});
 child.stdout.pipe(log,{end:false});child.stderr.pipe(log,{end:false});
 try{
  const [code,signalName]=await Promise.race([once(child,'close'),once(child,'error').then(([error])=>{throw error})]);
  log.write(`\n[exit ${code??signalName}]\n`);
  signal?.throwIfAborted();
  return code??1;
 }finally{clearTimeout(timer);signal?.removeEventListener('abort',stop);log.end();await once(log,'finish')}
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
