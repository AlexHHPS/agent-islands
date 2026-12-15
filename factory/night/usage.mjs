import {readdirSync,readFileSync,statSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {homedir} from 'node:os';

/** What is known of one agent's subscription budget: `leftPercent` of the tightest window and when that window resets, or nulls when the agent stores no usage. */
const UNKNOWN={leftPercent:null,resetsAt:null,windows:[],asOf:null,note:'no usage report'};
const windowName=minutes=>minutes>=10080?'week':minutes?Math.round(minutes/60)+'h':'window';

/** One account's budget from its windows: the tightest one leads, every window is listed, `asOf` says how old the reading is. */
export function budget(windows,asOf=null){
 if(!windows.length)return UNKNOWN;
 const tight=windows.reduce((a,b)=>b.leftPercent<a.leftPercent?b:a);
 const named=windows.map(w=>({window:windowName(w.minutes),leftPercent:Math.round(w.leftPercent),resetsAt:w.resetsAt}));
 return {leftPercent:Math.round(tight.leftPercent),resetsAt:tight.resetsAt,windows:named,asOf,note:named.map(w=>`${w.window} ${w.leftPercent}% left`).join(' · ')};
}

/** The Claude Code windows of one `usage_limits` session event (`unifiedWindows` of its rate limit report). */
export function claudeWindows(windows,now=Date.now()){
 return [['five_hour',300],['seven_day',10080]].filter(([k])=>typeof windows?.[k]?.utilization==='number').map(([k,minutes])=>{
  const w=windows[k],resetsAt=typeof w.resetsAt==='number'?w.resetsAt*1000:null;
  return {leftPercent:resetsAt!==null&&resetsAt<=now?100:Math.max(0,Math.min(100,100-w.utilization*100)),resetsAt:resetsAt!==null&&resetsAt>now?resetsAt:null,minutes};
 });
}
const LIMIT=/usage limit|rate limit|limit reached|hit your limit|limit exceeded|quota|out of credits|too many requests|\b429\b|resource_exhausted/i;

/** The Codex windows in one `rate_limits` record, as percent left and reset time in ms. */
export function codexWindows(limits,now=Date.now()){
 return ['primary','secondary'].map(k=>limits?.[k]).filter(w=>w&&typeof w.used_percent==='number').map(w=>{
  const resetsAt=typeof w.resets_at==='number'?w.resets_at*1000:null;
  // A window that already reset is full again, whatever the old record says.
  return {leftPercent:resetsAt!==null&&resetsAt<=now?100:Math.max(0,100-w.used_percent),resetsAt:resetsAt!==null&&resetsAt>now?resetsAt:null,minutes:w.window_minutes??null};
 });
}

/** The last `rate_limits` record of a Codex session file, or null. */
export function codexLimitsIn(text){
 const lines=text.split('\n');
 for(let i=lines.length-1;i>=0;i--){
  const at=lines[i].indexOf('"rate_limits":{');if(at<0)continue;
  try{const found=find(JSON.parse(lines[i]),'rate_limits');if(found?.primary||found?.secondary)return found}catch{/* a half-written line is skipped */}
 }
 return null;
}
function find(value,key){
 if(!value||typeof value!=='object')return null;
 if(key in value)return value[key];
 for(const child of Object.values(value)){const found=find(child,key);if(found)return found}
 return null;
}

function newestFiles(dir,count){
 const files=[];
 const walk=(path,depth)=>{for(const name of readdirSync(path)){const full=join(path,name),stat=statSync(full);if(stat.isDirectory()){if(depth<4)walk(full,depth+1)}else if(name.endsWith('.jsonl'))files.push([stat.mtimeMs,full])}};
 if(existsSync(dir))walk(dir,0);
 return files.sort((a,b)=>b[0]-a[0]).slice(0,count).map(f=>f[1]);
}

/** Budget of a Codex profile, read from the newest session files of its home (`~/.codex` or `~/.<profile>`). */
export function codexUsage(profile,{home=homedir(),now=Date.now()}={}){
 for(const file of newestFiles(join(home,'.'+(profile||'codex'),'sessions'),5)){
  const windows=codexWindows(codexLimitsIn(readFileSync(file,'utf8')),now);
  if(windows.length)return budget(windows,statSync(file).mtimeMs);
 }
 return UNKNOWN;
}

/** Budget of an agent before a run. Only Codex keeps its usage on disk; Claude Code's comes from its last job (see the factory's capacity) and the others run until they report a limit. */
export function readUsage(harness,profile,options){return harness==='codex'?codexUsage(profile,options):UNKNOWN}

/** True when an agent's own words say it ran out of usage. */
export const isLimitText=text=>LIMIT.test(String(text??''));

/** When a limit message says the agent may work again, in ms, or null when it names no time. */
export function parseReset(text,now=Date.now()){
 const t=String(text??'');
 const rel=/(?:in|after)\s+(\d+)\s*(minutes?|mins?|m|hours?|hrs?|h)\b/i.exec(t);
 if(rel)return now+Number(rel[1])*(/^h/i.test(rel[2])?3600000:60000);
 const clock=/reset[s]?(?:\s+\w+){0,2}?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(t);
 if(!clock)return null;
 let hour=Number(clock[1]);const minute=Number(clock[2]??0);
 if(clock[3])hour=hour%12+(/pm/i.test(clock[3])?12:0);
 if(hour>23||minute>59)return null;
 const at=new Date(now);at.setHours(hour,minute,0,0);
 if(at.getTime()<=now)at.setDate(at.getDate()+1);
 return at.getTime();
}
