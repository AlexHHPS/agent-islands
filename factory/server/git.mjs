import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {existsSync,rmSync} from 'node:fs';

const exec=promisify(execFile);
const AUTHOR=['-c','user.name=Agent Islands Factory','-c','user.email=factory@agent-islands.invalid'];
export const git=async(cwd,args,{signal}={})=>(await exec('git',args,{cwd,signal,maxBuffer:64*1024*1024,env:{...process.env,GIT_TERMINAL_PROMPT:'0'}})).stdout;

export async function resolveCommit(repo,ref){return (await git(repo,['rev-parse','--verify','--end-of-options',`${ref}^{commit}`])).trim()}

/** Recreates the attempt worktree from scratch so a restarted preparation never reuses half-written state. */
export async function addWorktree(repo,path,branch,sha,{signal}={}){
 if(existsSync(path)){
  await git(repo,['worktree','remove','--force',path],{signal}).catch(()=>rmSync(path,{recursive:true,force:true}));
 }
 await git(repo,['worktree','prune'],{signal});
 await git(repo,['worktree','add','-B',branch,path,sha],{signal});
}

/** Commits work the agent left uncommitted, then returns HEAD of the job branch. */
export async function commitPending(path,message){
 if((await git(path,['status','--porcelain','--untracked-files=all'])).trim()){
  await git(path,['add','-A','--','.',':(exclude).islands-pi']);
  if((await git(path,['diff','--cached','--name-only'])).trim())await git(path,[...AUTHOR,'commit','--no-verify','-m',message]);
 }
 return (await git(path,['rev-parse','HEAD'])).trim();
}

export const diff=(path,base,head)=>git(path,['diff','--binary',base,head]);
