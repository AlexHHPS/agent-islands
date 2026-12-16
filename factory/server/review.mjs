import {git} from './git.mjs';

export class ReviewError extends Error{}
const quiet=async(repo,args)=>{try{return (await git(repo,args)).trim()}catch{return null}};

/**
 * Brings an accepted job's commits into the project's branch on this machine. It never pushes.
 * The branch is the project's default branch, or the one the project has checked out. A branch that is checked out is
 * merged in place and only when it has no uncommitted changes; any other branch is only moved forward.
 */
export async function mergeResult(project,row){
 if(!row.changed)return {merged:false,branch:null};
 const repo=project.repo,current=await quiet(repo,['symbolic-ref','--quiet','--short','HEAD']),target=project.default_branch||current;
 if(!target)throw new ReviewError('The project is not on a branch, so there is nowhere to merge the result.');
 const ref=`refs/heads/${target}`,head=await quiet(repo,['rev-parse','--verify','--quiet',ref]);
 if(!head)throw new ReviewError(`The project has no branch named ${target}.`);
 if(await quiet(repo,['merge-base','--is-ancestor',row.result_sha,ref])!==null)return {merged:false,branch:target};
 if(target!==current){
  if((await quiet(repo,['worktree','list','--porcelain'])??'').split('\n').includes(`branch ${ref}`))throw new ReviewError(`${target} is checked out in another working copy. Merge the result there.`);
  if(await quiet(repo,['merge-base','--is-ancestor',ref,row.result_sha])===null)throw new ReviewError(`${target} has moved on since this job started. Ask for a continuation that brings the result up to date.`);
  if(await quiet(repo,['update-ref',ref,row.result_sha,head])===null)throw new ReviewError(`${target} changed while the result was being merged. Try again.`);
  return {merged:true,branch:target};
 }
 if(await quiet(repo,['status','--porcelain','--untracked-files=no'])!=='')throw new ReviewError('The project has uncommitted changes. Commit them or set them aside, then accept again.');
 if(await quiet(repo,['merge','--no-edit',row.result_sha])===null){
  await quiet(repo,['merge','--abort']);
  throw new ReviewError('The result does not merge cleanly with newer work in the project. Ask for a continuation that brings it up to date.');
 }
 return {merged:true,branch:target};
}
