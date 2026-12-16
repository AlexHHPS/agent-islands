import {readFileSync,writeFileSync,renameSync,realpathSync,statSync} from 'node:fs';
import {basename,isAbsolute} from 'node:path';
import {execFileSync} from 'node:child_process';
import {HARNESSES,readProjects} from './config.mjs';

/** A registration the owner can correct: a folder that is not a repository, a name already taken. */
export class ProjectError extends Error{}
const DEFAULT_TOOLS=['Read','Edit','Write','Glob','Grep','Bash'];
const line=(value,max)=>typeof value==='string'&&value.trim().length>0&&value.trim().length<=max&&!/[\0\r\n]/.test(value);
const slug=text=>text.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,40)||'project';
export const publicProject=({id,name,harnesses,implementer='claude-code',profile=null,profiles=null})=>({id,name,harnesses,implementer,profile,allowed_profiles:profiles});

// The file is replaced in one step and read back through the same checks the service applies at start.
function save(file,change){
 const doc=JSON.parse(readFileSync(file,'utf8'));
 doc.projects=change(Array.isArray(doc.projects)?doc.projects:[]);
 const next=file+'.next';
 writeFileSync(next,JSON.stringify(doc,null,1)+'\n',{mode:0o600});
 try{readProjects(next)}catch{throw new ProjectError('The project could not be saved.')}
 renameSync(next,file);
}

function repository(path){
 if(!line(path,1024)||!isAbsolute(path))throw new ProjectError('Choose the folder of the project.');
 let real;
 try{real=realpathSync(path);if(!statSync(real).isDirectory())throw Error()}catch{throw new ProjectError('That folder does not exist.')}
 const git=args=>execFileSync('git',['-C',real,...args],{stdio:['ignore','pipe','ignore'],timeout:10000}).toString().trim();
 let top;
 try{top=realpathSync(git(['rev-parse','--show-toplevel']))}catch{throw new ProjectError('That folder is not a git repository.')}
 if(top!==real)throw new ProjectError('Choose the top folder of the repository.');
 try{git(['rev-parse','--verify','HEAD^{commit}'])}catch{throw new ProjectError('The repository has no commits yet.')}
 return real;
}

/** Registers a repository on this machine as a project the factory can work on. */
export function addProject(file,body){
 if(typeof body!=='object'||body===null||Array.isArray(body))throw new ProjectError('The request must name a folder and a test command.');
 const repo=repository(body.repo);
 if(!line(body.test,400))throw new ProjectError('Write the command that runs the tests of the project.');
 if(body.name!==undefined&&!line(body.name,80))throw new ProjectError('The name must be a short line of text.');
 const name=(body.name??basename(repo)).trim();
 let created;
 save(file,projects=>{
  if(projects.some(p=>p.repo===repo))throw new ProjectError('That folder is already a project.');
  const base=slug(name);let id=base;
  for(let n=2;projects.some(p=>p.id===id);n++)id=`${base}-${n}`;
  created={id,name,repo,recipes:{test:body.test.trim()},harnesses:[...HARNESSES],allowedTools:[...DEFAULT_TOOLS]};
  return [...projects,created];
 });
 return created;
}

/** Forgets a project. Its repository, branches and past jobs stay as they are. */
export function removeProject(file,id){
 let found=false;
 save(file,projects=>{found=projects.some(p=>p.id===id);return projects.filter(p=>p.id!==id)});
 return found;
}
