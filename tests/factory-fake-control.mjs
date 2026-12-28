import {createServer} from 'node:net';
import {createInterface} from 'node:readline';
import {spawn,execFileSync} from 'node:child_process';
import {mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';

export const PORT=18787;
export const sleep=ms=>new Promise(r=>setTimeout(r,ms));
export async function waitFor(fn,label,timeout=20000){
 const end=Date.now()+timeout;
 for(;;){const value=await fn();if(value)return value;if(Date.now()>end)throw Error(`Timed out waiting for ${label}`);await sleep(50)}
}

/** JSON-lines stand-in for the Islands control socket (C1). The default agent adds sum(a,b) with a test. */
export class FakeControl{
 constructor(path,{harnesses={'claude-code':'available',codex:'available',pi:'missing',vibe:'available',hermes:'available'},profiles=[],hold=false,interrupt='confirm',agent=writeSum}={}){
  Object.assign(this,{path,harnesses,profiles,hold,interrupt,agent});
  this.sessions=new Map();this.requests=[];this.clients=new Set();this.startDelay=0;this.closeFails=false;
 }
 async listen(){
  rmSync(this.path,{force:true});
  this.server=createServer(socket=>{
   this.clients.add(socket);socket.on('close',()=>this.clients.delete(socket));socket.on('error',()=>{});
   createInterface({input:socket}).on('line',line=>this.handle(socket,JSON.parse(line)));
  });
  await new Promise(r=>this.server.listen(this.path,r));
  return this;
 }
 close(){for(const s of this.clients)s.destroy();return new Promise(r=>this.server.close(r))}
 count(op){return this.requests.filter(r=>r.op===op).length}
 send(socket,message){if(!socket.destroyed)socket.write(JSON.stringify(message)+'\n')}
 emit(session,type,data){
  const event={event:'session.event',sessionId:session.sessionId,seq:++session.seq,type,data,ts:new Date().toISOString()};
  session.events.push(event);
  for(const socket of session.subscribers)this.send(socket,event);
 }
 complete(sessionId,data={status:'completed',exitCode:0,text:'Done.'}){
  const session=this.sessions.get(sessionId);
  this.agent(session.projectRoot);
  this.emit(session,'usage_limits',{windows:{five_hour:{utilization:0.25,resetsAt:4102444800},seven_day:{utilization:0.5,resetsAt:4102444800}}});
  this.emit(session,'message',{role:'assistant',text:'Done.'});
  session.state='idle';this.emit(session,'result',data);
 }
 forget(){this.sessions.clear()}
 /** What Islands does to its sessions when the app quits and reopens. */
 detachAll(){for(const s of this.sessions.values())if(!s.closed)s.state='detached'}
 handle(socket,request){
  this.requests.push(request);
  const ok=result=>this.send(socket,{id:request.id,ok:true,result}),fail=(code,message)=>this.send(socket,{id:request.id,ok:false,error:{code,message}});
  const session=this.sessions.get(request.sessionId);
  switch(request.op){
   case 'health':return ok({protocol:1,version:'9.9.9-fake',sessions:this.sessions.size,harnesses:this.harnesses,profiles:this.profiles});
   case 'session.start':{
    if(this.harnesses[request.harness]!=='available')return fail('harness_unavailable','missing');
    if(request.profile&&!this.profiles.some(p=>p.id===request.profile&&p.harness===request.harness))return fail('profile_unavailable','no such profile');
    const s={profile:request.profile??null,sessionId:randomUUID(),providerSessionId:randomUUID(),jobId:request.jobId,projectRoot:request.projectRoot,harness:request.harness,allowedTools:request.allowedTools,state:'running',seq:0,events:[],subscribers:new Set()};
    this.sessions.set(s.sessionId,s);setTimeout(()=>ok({sessionId:s.sessionId,providerSessionId:s.providerSessionId,state:s.state}),this.startDelay);
    this.emit(s,'message',{role:'assistant',text:'Working on it.'});
    if(!this.hold)setTimeout(()=>this.complete(s.sessionId),50);
    return;
   }
   case 'session.send':
    if(!session)return fail('not_found','unknown session');
    if(session.state==='running')return fail('busy','The session is still working on a turn.');
    session.state='running';this.emit(session,'message',{role:'user',text:request.prompt});
    if(!this.hold)setTimeout(()=>this.complete(session.sessionId),50);
    return ok({sessionId:session.sessionId,state:'running'});
   case 'session.resume':return session?ok({sessionId:session.sessionId,state:session.state}):fail('not_found','unknown session');
   case 'session.subscribe':
    if(!session)return fail('not_found','unknown session');
    session.subscribers.add(socket);socket.on('close',()=>session.subscribers.delete(socket));
    ok({sessionId:session.sessionId,seq:session.seq});
    for(const e of session.events)if(e.seq>request.afterSeq)this.send(socket,e);
    return;
   case 'session.interrupt':
    if(!session)return fail('not_found','unknown session');
    if(session.closed)return fail('closed','the session is closed');
    if(session.state!=='running')return fail('not_running','no turn to interrupt');
    if(this.interrupt!=='confirm')return fail('interrupt_unconfirmed','process still running');
    session.state='interrupted';this.emit(session,'result',{status:'interrupted',exitCode:130});
    return ok({sessionId:session.sessionId,state:'interrupted',exitCode:130});
   case 'session.close':
    if(!session)return fail('not_found','unknown session');
    if(this.closeFails)return fail('internal','close failed');
    session.closed=true;return ok({sessionId:session.sessionId,state:'closed'});
   case 'session.list':return ok({sessions:[...this.sessions.values()].map(({sessionId,providerSessionId,jobId,projectRoot,state,seq,closed,profile})=>({sessionId,providerSessionId,jobId,projectRoot,state:closed?'closed':state,seq,profile}))});
   case 'feedback.open':return this.feedbackRefused?fail('unavailable','The window is not ready.'):ok({accepted:true});
   default:return fail('unknown_op',request.op);
  }
 }
}

export function writeSum(root){
 writeFileSync(join(root,'sum.js'),'export const sum=(a,b)=>a+b;\n');
 writeFileSync(join(root,'sum.test.js'),"import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport {sum} from './sum.js';\ntest('sum',()=>assert.equal(sum(2,3),5));\n");
}
export function writeFailingTest(root){
 writeFileSync(join(root,'sum.test.js'),"import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('sum',()=>assert.equal(1,2));\n");
}

export function makeRepo(dir){
 mkdirSync(dir,{recursive:true});
 const git=(...args)=>execFileSync('git',args,{cwd:dir,stdio:'pipe'}).toString().trim();
 git('init','-q','-b','main');
 writeFileSync(join(dir,'package.json'),JSON.stringify({name:'demo',type:'module',private:true})+'\n');
 git('add','.');git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-q','-m','init');
 return git('rev-parse','HEAD');
}

export function writeRegistry(home,repo,overrides={}){
 mkdirSync(home,{recursive:true,mode:0o700});
 writeFileSync(join(home,'projects.json'),JSON.stringify({projects:[{id:'factory-demo',name:'Factory demo',repo,recipes:{test:'node --test'},harnesses:['claude-code','codex','pi','vibe','hermes'],allowedTools:['Read','Edit','Write','Bash(node --test*)'],...overrides}]}));
}

/** Starts the real factory-control process against a temp state dir and the fake socket. */
export async function startFactory(home,socket){
 const child=spawn(process.execPath,['--disable-warning=ExperimentalWarning',resolve('factory/server/main.mjs')],{env:{...process.env,FACTORY_HOME:home,FACTORY_PORT:String(PORT),FACTORY_CONTROL_SOCK:socket},stdio:['ignore','ignore','pipe']});
 let output='';child.stderr.on('data',d=>{output+=d});
 await waitFor(()=>output.includes('listening')||child.exitCode!==null,'factory-control to listen');
 if(child.exitCode!==null)throw Error(`factory-control exited: ${output}`);
 child.output=()=>output;
 return child;
}
export async function stopFactory(child,signal='SIGTERM'){if(child.exitCode===null&&child.signalCode===null){child.kill(signal);await new Promise(r=>child.once('exit',r))}}

export function client(token){
 return async(method,path,body,headers={})=>{
  const res=await fetch(`http://127.0.0.1:${PORT}${path}`,{method,headers:{...(token?{authorization:`Bearer ${token}`}:{}),...(body?{'content-type':'application/json'}:{}),...headers},body:body?JSON.stringify(body):undefined});
  const type=res.headers.get('content-type')||'';
  return {status:res.status,body:type.includes('json')?await res.json():Buffer.from(await res.arrayBuffer())};
 };
}

export const jobBody=(overrides={})=>({project_id:'factory-demo',title:'Add sum(a,b) with a test',prompt:'Add sum(a,b) in sum.js with a node:test test.',base_commit:null,execution:{implementer:'claude-code'},source:{channel:'local',source_message_id:randomUUID(),principal:'owner'},idempotency_key:randomUUID(),...overrides});
