import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {join,dirname,isAbsolute} from 'node:path';
import {lstatSync,realpathSync,mkdirSync,openSync,readSync,closeSync,readFileSync,writeFileSync,copyFileSync,constants,readdirSync} from 'node:fs';
import {isSafeArtifactPath,REPORT_DIR} from './artifacts.mjs';

const defaults=['screenshots','public/gallery','frontend/.access-shots','.atelier'];
const sha=data=>createHash('sha256').update(data).digest('hex');
const stat=file=>lstatSync(file,{throwIfNoEntry:false});
const fields=bytes=>new TextDecoder('utf-8',{fatal:true}).decode(bytes).split('\0').filter(Boolean);

// Never let an inherited index, git-dir or work-tree redirect maintenance.
export function gitBytes(cwd,...args){
 const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('GIT_')));
 return execFileSync('git',['--no-optional-locks','--literal-pathspecs','-c','core.fsmonitor=false','-c','core.untrackedCache=false',...args],
  {cwd,env:{...env,GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0'},stdio:'pipe',maxBuffer:128*1024*1024,timeout:120000});
}

function safe(path){
 if(!isSafeArtifactPath(path)||path.includes('\0')||path.split('/').some(p=>p==='.'||p.toLowerCase()==='.git'))throw Error('Unsafe relative path: '+path);
 return path;
}

// The caller supplies a canonical root. Check every existing component,
// including dangling links, before opening anything or making directories.
export function checked(root,path,create=false){
 let file=root;
 for(const part of safe(path).split('/')){
  file=join(file,part);
  if(create&&!stat(file))mkdirSync(file,{mode:0o700});
  const info=stat(file);
  if(info?.isSymbolicLink()||(info&&realpathSync(file)!==file))throw Error('Unsafe link: '+path);
  if(create&&!info.isDirectory())throw Error('Not a directory: '+path);
 }
 return file;
}

function digest(file){
 const hash=createHash('sha256'),buf=Buffer.allocUnsafe(65536);
 const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{for(let n;(n=readSync(fd,buf,0,buf.length,null));)hash.update(buf.subarray(0,n))}
 finally{closeSync(fd)}
 return hash.digest('hex');
}

export function ownership(repo,root,job,result){
 if(!isAbsolute(repo)||!stat(join(root,'.git'))?.isFile())throw Error('Not a linked worktree');
 const ref='refs/heads/job/'+job;
 const records=gitBytes(repo,'worktree','list','--porcelain','-z').toString().split('\0\0');
 const record=records.map(r=>r.split('\0')).find(r=>r[0]==='worktree '+root);
 if(!record?.includes('branch '+ref)||record.some(s=>/^(locked|prunable)/.test(s)))throw Error('Foreign, locked or unregistered worktree');
 const head=gitBytes(repo,'rev-parse','--verify',ref).toString().trim();
 if(!record.includes('HEAD '+head)||result&&result!==head)throw Error('Job branch moved');
 const common=realpathSync(gitBytes(repo,'rev-parse','--path-format=absolute','--git-common-dir').toString().trim());
 const admin=realpathSync(gitBytes(root,'rev-parse','--absolute-git-dir').toString().trim());
 if(dirname(admin)!==join(common,'worktrees')||readFileSync(join(admin,'gitdir'),'utf8').trim()!==join(root,'.git')||
    gitBytes(root,'rev-parse','--show-toplevel').toString().trim()!==root||
    gitBytes(root,'symbolic-ref','HEAD').toString().trim()!==ref)throw Error('Worktree registration mismatch');
 if(['index.lock','MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','rebase-merge','rebase-apply','BISECT_LOG','sequencer'].some(p=>stat(join(admin,p))))throw Error('Git operation in progress');
 return head;
}

function files(root,path,add){
 const file=checked(root,path),info=stat(file);
 if(!info)return;
 if(info.isDirectory()){
  for(const entry of readdirSync(file))files(root,path+'/'+entry,add);
 }else if(info.isFile())add(path);
 else throw Error('Unsupported special file: '+path);
}

// A nested repository may itself be ignored. Neither its working files nor
// its private history are ours to remove. Never traverse a symlink.
function checkNested(root,device,top=true){
 for(const item of readdirSync(root,{withFileTypes:true})){
  if(item.name.toLowerCase()==='.git'&&!top)throw Error('Nested repository');
  if(!item.isDirectory())continue;
  const path=join(root,item.name),info=lstatSync(path);
  if(!info.isDirectory()||info.dev!==device)throw Error('Nested mount or replaced directory');
  checkNested(path,device,false);
 }
}

// Two patches also preserve a staged edit subsequently reversed on disk.
// Keep raw working files too (clean filters can change their representation).
export function snapshot(root,head,project,base){
 const git=(...args)=>gitBytes(root,...args);
 checkNested(root,lstatSync(root).dev);
 const captures=project.cleanupCaptureDirs??defaults;
 if(!Array.isArray(captures))throw Error('Invalid cleanupCaptureDirs');
 const paths=new Set();
 for(const dir of [...captures,REPORT_DIR]){
  if(typeof dir!=='string')throw Error('Invalid capture path');
  files(root,dir.replace(/\/$/,''),p=>paths.add(p));
 }
 const entries=fields(git('ls-files','-v','--stage','-z'));
 if(entries.some(e=>/^(?:[a-zS]|. 160000|. \d+ \w+ [123]\t)/.test(e)))throw Error('Submodule, hidden index entry or conflict');
 const status=git('status','--porcelain=v1','-z','--untracked-files=all','--ignore-submodules=none');
 const patches={};
 const diff=['diff','--no-ext-diff','--no-textconv','--no-renames','--binary','--full-index','--src-prefix=a/','--dst-prefix=b/'];
 if(base&&base!==head){
  if(!/^[a-f0-9]{40,64}$/.test(base))throw Error('Invalid base commit');
  patches['committed.patch']=git(...diff,base,head,'--');
 }
 if(status.length){
  for(const file of fields(git('ls-files','--others','--exclude-standard','-z')))paths.add(safe(file));
  for(const file of fields(git('diff','--no-ext-diff','--no-renames','--name-only','-z','HEAD'))){
   if(stat(checked(root,file)))paths.add(file);
  }
  patches['staged.patch']=git(...diff,'--cached','HEAD');
  patches['working.patch']=git(...diff);
 }
 const rows=[...paths].sort().map(path=>{
  const file=checked(root,path),info=stat(file);
  if(!info?.isFile())throw Error('Not a regular file: '+path);
  return {path,sha256:digest(file),bytes:info.size,mode:info.mode&0o777};
 });
 const meta={head,status:sha(status),files:rows,patches:Object.entries(patches).map(([path,b])=>({path,bytes:b.length,sha256:sha(b)}))};
 return {meta,patches,dirty:status.length>0};
}

export function verify(dir,rows){
 for(const row of rows){
  const file=checked(dir,row.path),info=stat(file);
  if(!info?.isFile()||info.size!==row.bytes||digest(file)!==row.sha256)throw Error('Verification failed: '+row.path);
 }
}

// Publish only a complete set. Interrupted copies are never overwritten or
// treated as proof; the next pass can use an already verified identical set.
export function preserve(home,relative,root,snap,prior,copy=copyFileSync){
 const dir=checked(home,'artifacts/'+relative,true);
 const metadata=Buffer.from(JSON.stringify(snap.meta,null,2)+'\n');
 const suffix=sha(metadata),existing=prior.find(r=>r.path.startsWith('recovery/'+suffix+'-')&&r.path.endsWith('/snapshot.json'));
 const prefix=existing?dirname(existing.path):'recovery/'+suffix+'-'+randomUUID();
 const rows=[];
 function put(path,details,write){
  const name=prefix+'/'+path;
  if(!existing){
   checked(dir,dirname(name),true);
   write(checked(dir,name));
  }
  rows.push({path:name,bytes:details.bytes,sha256:details.sha256});
 }
 for(const row of snap.meta.files)put('files/'+row.path,row,to=>copy(checked(root,row.path),to,constants.COPYFILE_EXCL));
 for(const row of snap.meta.patches)put(row.path,row,to=>writeFileSync(to,snap.patches[row.path],{flag:'wx',mode:0o600}));
 put('snapshot.json',{bytes:metadata.length,sha256:sha(metadata)},to=>writeFileSync(to,metadata,{flag:'wx',mode:0o600}));
 verify(dir,rows);
 return rows;
}
