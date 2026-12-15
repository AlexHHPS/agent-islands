#!/usr/bin/env node
import {join} from 'node:path';
import {homedir} from 'node:os';
import {existsSync,readFileSync,readdirSync,writeFileSync,rmSync,mkdirSync} from 'node:fs';
import {spawn,execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {loadConfig,readProjects} from '../server/config.mjs';
import {NightQueue} from './queue.mjs';
import {runNight,nextAt,candidates,localDate,DEFAULTS} from './night.mjs';
import {readUsage} from './usage.mjs';

const LABEL='studio.agentislands.factory-night',PLIST=join(homedir(),'Library/LaunchAgents',LABEL+'.plist');
const USAGE=`Usage: night <command>
  pin <project> <task text> [--agent codex]   queue a task for the next night
  list                                        the queue
  drop <task id>                              remove a task
  status                                      agents, and the usage each has left
  run [--until 07:30 | --for 6h] [--max-tasks 6] [--dry-run]
  report                                      the latest morning report
  schedule <HH:MM> [--until 07:30]            run every night at that time (only works when tasks are queued)
  unschedule`;

const config=loadConfig(),queue=new NightQueue(join(config.home,'night-queue.json')),nights=join(config.home,'night');
const settings=()=>{const file=join(config.home,'night.json');return existsSync(file)?JSON.parse(readFileSync(file,'utf8')):{}};
const api=async(method,path,body)=>{
 const res=await fetch(`http://127.0.0.1:${config.port}${path}`,{method,headers:{authorization:`Bearer ${config.token}`,...(body?{'content-type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
 return {status:res.status,body:await res.json()};
};
function flags(args){
 const out={_:[]};
 for(let i=0;i<args.length;i++){if(args[i].startsWith('--')){const key=args[i].slice(2);out[key]=args[i+1]===undefined||args[i+1].startsWith('--')?true:args[++i]}else out._.push(args[i])}
 return out;
}
function span(text){
 const m=/^(?:(\d+)h)?(?:(\d+)m)?$/.exec(text);
 if(!m||!(m[1]||m[2]))throw Error(`"${text}" is not a duration such as 6h or 1h30m`);
 return (Number(m[1]??0)*60+Number(m[2]??0))*60000;
}
const describe=event=>{
 const {ts,type,...rest}=event;
 return `${new Date(ts).toTimeString().slice(0,5)} ${type.padEnd(9)} ${Object.entries(rest).map(([k,v])=>`${k}=${v}`).join(' ')}`;
};

const commands={
 pin({_:[project,...words],agent}){
  const text=words.join(' ');
  if(!project||!text.trim())throw Error('Give a project id and the task text.');
  const known=readProjects(config.projectsFile).find(p=>p.id===project);
  if(!known)throw Error(`Project "${project}" is not registered. Registered: ${readProjects(config.projectsFile).map(p=>p.id).join(', ')}`);
  if(agent&&!known.harnesses.includes(agent))throw Error(`The project does not allow the ${agent} agent.`);
  const task=queue.pin({project_id:project,text,implementer:agent||null});
  console.log(`Queued ${task.id} for ${project}: ${task.title}`);
 },
 list(){
  const tasks=queue.read();
  if(!tasks.length)return console.log('The night queue is empty.');
  for(const t of tasks)console.log(`${t.id}  ${t.status.padEnd(8)} ${t.project_id.padEnd(16)} ${t.title}${t.attempts.length?`  [${t.attempts.map(a=>`${a.implementer}:${a.limit?'limit':a.state}`).join(', ')}]`:''}`);
 },
 drop({_:[id]}){console.log(queue.remove(id)?`Removed ${id}`:`No task ${id}`)},
 async status(){
  const health=(await api('GET','/v1/health')).body,cfg={...DEFAULTS,...settings()};
  console.log(`Agent Islands ${health.daemon_connected?'connected':'NOT running'} · reserve ${cfg.reserve_percent}% · wake ${cfg.wake}`);
  for(const [harness,state] of Object.entries(health.harnesses)){
   const profiles=health.profiles.filter(p=>p.harness===harness).map(p=>p.id);
   for(const profile of harness==='codex'&&profiles.length?profiles:[null]){
    const u=readUsage(harness,profile);
    console.log(`  ${(harness+(profile?` (${profile})`:'')).padEnd(28)} ${state.padEnd(10)} ${u.leftPercent===null?'runs until it reports a limit':`${u.leftPercent}% left · ${u.note}${u.resetsAt?` · resets ${new Date(u.resetsAt).toLocaleString()}`:''}`}`);
   }
  }
  const pending=queue.read().filter(t=>t.status==='pending');
  console.log(`${pending.length} task(s) queued`);
  for(const t of pending){const p=readProjects(config.projectsFile).find(p=>p.id===t.project_id);console.log(`  ${t.id} ${t.project_id}: ${t.title} → ${p?candidates(t,p,health.harnesses,cfg.order).join(', ')||'no agent available':'project not registered'}`)}
 },
 async run(opts){
  const cfg={...settings(),...(opts['max-tasks']?{max_tasks:Number(opts['max-tasks'])}:{})};
  const until=opts.for?Date.now()+span(opts.for):nextAt(opts.until||cfg.wake||DEFAULTS.wake);
  if(!queue.read().some(t=>t.status==='pending'))return console.log('The night queue is empty; nothing to do.');
  // The Mac stays awake for as long as this process lives.
  if(!opts['dry-run'])spawn('caffeinate',['-i','-w',String(process.pid)],{stdio:'ignore',detached:true}).on('error',()=>{}).unref();
  const out=join(nights,localDate(Date.now())+(opts['dry-run']?'-dry-run':''));
  const before=opts['dry-run']?queue.read():null;
  const result=await runNight({api,queue,projects:()=>readProjects(config.projectsFile),settings:cfg,until,out,dryRun:Boolean(opts['dry-run']),log:e=>console.log(describe(e))});
  if(before)queue.write(before);
  console.log(`\n${result.report}\nReport: ${join(out,'REPORT.md')}`);
 },
 report(){
  const dirs=existsSync(nights)?readdirSync(nights).filter(d=>existsSync(join(nights,d,'REPORT.md'))&&!d.endsWith('-dry-run')).sort():[];
  console.log(dirs.length?readFileSync(join(nights,dirs[dirs.length-1],'REPORT.md'),'utf8'):'No night has run yet.');
 },
 schedule({_:[at],until}){
  const m=/^([01]?\d|2[0-3]):([0-5]\d)$/.exec(at??'');
  if(!m)throw Error('Give the start time, such as 23:30.');
  if(until)nextAt(until);
  const args=[process.execPath,'--disable-warning=ExperimentalWarning',fileURLToPath(import.meta.url),'run',...(until?['--until',until]:[])],log=join(config.home,'night.log');
  const xml=s=>s.replace(/&/g,'&amp;').replace(/</g,'&lt;');
  mkdirSync(join(homedir(),'Library/LaunchAgents'),{recursive:true});
  writeFileSync(PLIST,`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
 <key>Label</key><string>${LABEL}</string>
 <key>ProgramArguments</key><array>${args.map(a=>`<string>${xml(a)}</string>`).join('')}</array>
 <key>StartCalendarInterval</key><dict><key>Hour</key><integer>${Number(m[1])}</integer><key>Minute</key><integer>${Number(m[2])}</integer></dict>
 <key>StandardOutPath</key><string>${xml(log)}</string>
 <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`);
  const domain=`gui/${process.getuid()}`;
  try{execFileSync('launchctl',['bootout',`${domain}/${LABEL}`],{stdio:'ignore'})}catch{/* not loaded yet */}
  execFileSync('launchctl',['bootstrap',domain,PLIST]);
  console.log(`The night starts every day at ${at}${until?` and ends at ${until}`:''}. It does nothing when the queue is empty. Log: ${log}`);
 },
 unschedule(){
  try{execFileSync('launchctl',['bootout',`gui/${process.getuid()}/${LABEL}`],{stdio:'ignore'})}catch{/* not loaded */}
  rmSync(PLIST,{force:true});console.log('The nightly start is removed.');
 },
};

const [name,...rest]=process.argv.slice(2);
if(!commands[name]){console.log(USAGE);process.exit(name?2:0)}
try{await commands[name](flags(rest))}catch(error){console.error(error.message);process.exit(1)}
