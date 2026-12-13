import {mkdirSync,chmodSync,existsSync,readFileSync,writeFileSync} from 'node:fs';
import {join,isAbsolute,dirname} from 'node:path';
import {homedir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const support=join(homedir(),'Library/Application Support/Agent Islands');
const here=dirname(fileURLToPath(import.meta.url));
export const HARNESSES=['claude-code','codex','pi'];

export function loadConfig(env=process.env){
 const home=env.FACTORY_HOME||join(support,'factory');
 for(const dir of [home,join(home,'artifacts'),join(home,'workspaces')]){mkdirSync(dir,{recursive:true,mode:0o700});chmodSync(dir,0o700)}
 return {home,port:Number(env.FACTORY_PORT||8787),controlSocket:env.FACTORY_CONTROL_SOCK||join(support,'control/control.sock'),token:ensureToken(join(home,'token')),projectsFile:ensureProjects(join(home,'projects.json')),version:packageVersion()};
}

function ensureToken(file){
 if(!existsSync(file))writeFileSync(file,randomBytes(32).toString('hex')+'\n',{mode:0o600,flag:'wx'});
 chmodSync(file,0o600);
 const token=readFileSync(file,'utf8').trim();
 if(token.length<32)throw Error('Factory token file is too short');
 return token;
}

function ensureProjects(file){
 if(!existsSync(file))writeFileSync(file,JSON.stringify({projects:[{id:'factory-demo',name:'Factory demo',repo:join(homedir(),'Brein/projects/factory-demo'),recipes:{test:'node --test'},harnesses:[...HARNESSES],allowedTools:['Read','Edit','Write','Bash(node --test*)']}]},null,1)+'\n',{mode:0o600});
 return file;
}

const isText=value=>typeof value==='string'&&value.trim().length>0;
function validProject(p){
 return isText(p?.id)&&isText(p.name)&&isText(p.repo)&&isAbsolute(p.repo)&&isText(p.recipes?.test)
  &&Array.isArray(p.harnesses)&&p.harnesses.every(h=>HARNESSES.includes(h))&&Array.isArray(p.allowedTools)&&p.allowedTools.every(isText)
  &&(p.default_branch===undefined||isText(p.default_branch));
}

export function readProjects(file){
 const projects=JSON.parse(readFileSync(file,'utf8')).projects;
 if(!Array.isArray(projects))throw Error('projects.json must contain a projects array');
 const invalid=projects.find(p=>!validProject(p));
 if(invalid)throw Error(`Invalid project entry in projects.json: ${invalid?.id??'(no id)'}`);
 return projects;
}

function packageVersion(){
 const candidates=[[join(here,'../../package.json'),text=>JSON.parse(text).version],[join(here,'../../../Info.plist'),text=>text.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/)?.[1]]];
 for(const [file,parse] of candidates)if(existsSync(file)){const version=parse(readFileSync(file,'utf8'));if(version)return version}
 return 'unknown';
}
