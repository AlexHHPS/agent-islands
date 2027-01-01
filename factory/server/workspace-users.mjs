import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {setTimeout as wait} from 'node:timers/promises';
import {existsSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {homedir} from 'node:os';

const exec=promisify(execFile);
const inside=(root,path)=>path===root||path.startsWith(root.endsWith('/')?root:root+'/');
async function output(command,args){
 const {stdout,stderr}=await exec(command,args,{timeout:20000,maxBuffer:96*1024*1024});
 if(stderr.trim())throw Error(command+': '+stderr.trim().slice(0,200));
 return stdout;
}

// NUL fields, not whitespace columns: factory paths contain spaces.
export function references(list,root){
 const users=new Map();
 let pid,name,fd;
 for(const field of list.split('\0')){
  const tag=field.replace(/^\n/,'');
  if(tag.startsWith('p')){pid=Number(tag.slice(1));name=fd=''}
  if(tag.startsWith('c'))name=tag.slice(1);
  if(tag.startsWith('f'))fd=tag.slice(1);
  if(!tag.startsWith('n')||!inside(root,tag.slice(1)))continue;
  if(!Number.isSafeInteger(pid)||pid<1)throw Error('Invalid process inventory');
  const user=users.get(pid)??{pid,name,cwd:false};
  if(fd==='cwd')user.cwd=true;
  users.set(pid,user);
 }
 return [...users.values()];
}

async function mounts(hasReferences){
 const sockets=['/var/run/docker.sock',join(homedir(),'.docker/run/docker.sock')];
 if(!hasReferences&&!sockets.some(s=>existsSync(s))&&!process.env.DOCKER_HOST&&!process.env.DOCKER_CONTEXT)return [];
 const ids=(await output('docker',['ps','-q','--no-trunc'])).trim().split(/\s+/).filter(Boolean);
 if(!ids.length)return [];
 const data=await output('docker',['inspect','--format','{{json .Mounts}}',...ids]);
 return data.trim().split('\n').flatMap(line=>JSON.parse(line)??[]).map(m=>{
  const path=m.Source.replace(/^\/host_mnt\//,'/');
  return existsSync(path)?realpathSync(path):path;
 });
}

const dockerBackend=name=>/^(?:com\.docke|com\.docker(?:\.|$)|Docker(?:$| )|virtiofsd$)/i.test(name);
export function classifyUsers(root,users,paths){
 const mounted=paths.some(path=>inside(root,path)||inside(path,root));
 // Only Docker Desktop's file-sharing backend may retain stale references.
 const relevant=users.filter(u=>u.cwd||!dockerBackend(u.name));
 if(mounted)relevant.push({name:'Docker mount',cwd:false});
 return relevant;
}
export async function inspectUsers(root){
 const users=references(await output('lsof',['-nP','-F0pcfn']),root);
 return classifyUsers(root,users,await mounts(users.some(u=>dockerBackend(u.name))));
}

// ps is a veto, never a selector. In particular, a worker's parent can be
// the shared Perplexity daemon rather than the runner.
async function identity(pid){
 if(pid<=1||pid===process.pid||pid===process.ppid)return null;
 const line=await output('ps',['-ww','-p',String(pid),'-o','uid=,lstart=,command=']);
 if(Number(line.trim().split(/\s+/)[0])!==process.getuid())return null;
 if(/perplexity|docker|gradledaemon|kotlincompiledaemon|agent islands\.app|virtiofsd/i.test(line))return null;
 return line;
}

async function signalInside(root,user,signal){
 try{
  if(!user.identity||await identity(user.pid)!==user.identity)return false;
  const list=await output('lsof',['-nP','-a','-p',String(user.pid),'-d','cwd','-F0pcfn']);
  if(!references(list,root).some(u=>u.pid===user.pid&&u.cwd))return false;
  process.kill(user.pid,signal);
  return true;
 }catch(error){if(error.code==='ESRCH'||error.code===1)return false;throw error}
}

export async function settleUsers(root,apply,guard,inspect=inspectUsers){
 const users=await inspect(root),targets=[],blocked=[],signals=[];
 for(const user of users){
  const id=user.cwd&&!dockerBackend(user.name)&&await identity(user.pid);
  if(id)targets.push({...user,identity:id});
  else blocked.push(user);
 }
 if(apply&&targets.length){
  for(const signal of ['SIGTERM','SIGKILL']){
   guard();
   for(const user of targets)if(await signalInside(root,user,signal))signals.push([user.pid,signal]);
   await wait(signal==='SIGTERM'?1500:250);
  }
 }
 return {signals,targets:targets.map(t=>t.pid),blocked:apply&&targets.length?await inspect(root):blocked};
}
