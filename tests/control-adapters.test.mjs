import {spawn,execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,rmSync,readFileSync,writeFileSync,realpathSync,existsSync} from 'node:fs';
import {createConnection} from 'node:net';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import assert from 'node:assert/strict';

// Managed codex and pi sessions over the control socket, against tests/fixtures/fake-codex and fake-pi.
const root=mkdtempSync(join(tmpdir(),'islands-adapters-'));
const dir=join(root,'control'),db=join(root,'sessions.sqlite'),codexState=join(root,'codex'),piState=join(root,'pi'),codexHome=join(root,'codex-home'),project=join(root,'factory-demo');
for(const d of [codexState,piState,codexHome,project])mkdirSync(d);
const binary=join(root,'control-server');
const env={...process.env,AI_CONTROL_DIR:dir,AI_CONTROL_DB:db,AI_CLAUDE_BIN:'',AI_CODEX_BIN:resolve('tests/fixtures/fake-codex'),AI_PI_BIN:resolve('tests/fixtures/fake-pi'),FAKE_CODEX_STATE:codexState,FAKE_PI_STATE:piState,CODEX_HOME:codexHome};
const lines=file=>existsSync(file)?readFileSync(file,'utf8').trim().split('\n').filter(Boolean).map(l=>JSON.parse(l)):[];
const alive=pid=>{try{process.kill(pid,0);return true}catch{return false}};
const protocol=JSON.parse(readFileSync('tests/fixtures/codex-app-server-protocol.json','utf8'));

function startServer(extra={}){
  return new Promise((resolve,reject)=>{
    const p=spawn(binary,[],{env:{...env,...extra},stdio:['ignore','pipe','pipe']});let out='';
    const timer=setTimeout(()=>reject(Error('server did not start: '+out)),10000);
    p.stdout.on('data',d=>{out+=d;if(out.includes('READY')){clearTimeout(timer);resolve({process:p,output:()=>out})}});
    p.stderr.on('data',d=>out+=d);
    p.on('exit',code=>{clearTimeout(timer);reject(Object.assign(Error('server exited '+code+': '+out),{code,out}))});
  });
}
const stopServer=s=>new Promise(r=>{s.process.removeAllListeners('exit');s.process.on('exit',r);s.process.kill('SIGTERM')});

function client(){
  const socket=createConnection(join(dir,'control.sock'));let buffer='',next=1;const pending=new Map(),events=[],waiters=[];
  socket.on('data',d=>{buffer+=d;let i;while((i=buffer.indexOf('\n'))>=0){const msg=JSON.parse(buffer.slice(0,i));buffer=buffer.slice(i+1);
    if(msg.event){events.push(msg);for(const w of [...waiters])w()}else{pending.get(msg.id)?.(msg);pending.delete(msg.id)}}});
  const ready=new Promise((res,rej)=>{socket.once('connect',res);socket.once('error',rej)});
  return {events,ready,close:()=>socket.end(),
    request:async(op,params={})=>{await ready;const id=next++;const reply=new Promise((r,rej)=>{const t=setTimeout(()=>rej(Error(op+' got no reply')),30000);pending.set(id,m=>{clearTimeout(t);r(m)})});socket.write(JSON.stringify({id,protocol:1,op,...params})+'\n');return reply},
    until:(test,ms=15000)=>new Promise((res,rej)=>{const t=setTimeout(()=>rej(Error('timeout waiting for event; got '+JSON.stringify(events.map(e=>[e.seq,e.type,e.data.status])))),ms);
      const check=()=>{const hit=events.find(test);if(hit){clearTimeout(t);waiters.splice(waiters.indexOf(check),1);res(hit)}};waiters.push(check);check()})};
}
const ok=reply=>{assert.equal(reply.ok,true,JSON.stringify(reply));return reply.result};
const failsWith=(reply,code)=>{assert.equal(reply.ok,false,JSON.stringify(reply));assert.equal(reply.error.code,code,JSON.stringify(reply))};
const resultAfter=(c,seq)=>c.until(e=>e.type==='result'&&e.seq>seq);
const turnTypes=(c,afterSeq,lastSeq)=>c.events.filter(e=>e.seq>afterSeq&&e.seq<=lastSeq).map(e=>e.type);

// Every message in either direction must match the pinned codex app-server protocol subset.
function conforms(shape,body,what){
  for(const key of shape.required)assert(key in body,what+' lacks required '+key+': '+JSON.stringify(body));
  for(const key of Object.keys(body))assert(shape.properties.includes(key),what+' has unknown field '+key);
}
function checkCodexProtocol(){
  const sent=lines(join(codexState,'in.jsonl')),received=lines(join(codexState,'out.jsonl')),methods=new Map();
  for(const m of sent){
    if(m.method==='initialized'||m.method===undefined)continue;
    assert(protocol.requests[m.method],'request outside the pinned protocol: '+m.method);
    conforms(protocol.requests[m.method],m.params,m.method);methods.set(m.id,m.method);
    if('sandbox' in m.params)assert(protocol.enums.SandboxMode.includes(m.params.sandbox));
    if('approvalPolicy' in m.params)assert(protocol.enums.AskForApproval.includes(m.params.approvalPolicy));
    for(const input of m.params.input??[])conforms(protocol.userInputText,input,'turn input');
  }
  for(const m of sent.filter(m=>m.method===undefined))assert(protocol.serverRequests['item/commandExecution/requestApproval'].decisions.includes(m.result.decision));
  for(const m of received){
    if(m.method&&m.id===undefined){
      conforms({...protocol.notifications[m.method],properties:protocol.notifications[m.method].properties},m.params,m.method);
      if(m.params.turn)assert(protocol.enums.TurnStatus.includes(m.params.turn.status));
      if(m.params.item){const shape=protocol.items[m.params.item.type];assert(shape,'unpinned item '+m.params.item.type);for(const key of shape.required)assert(key in m.params.item,m.params.item.type+' lacks '+key)}
    }else if(m.result&&methods.has(m.id)){for(const key of protocol.responses[methods.get(m.id)].required)assert(key in m.result,methods.get(m.id)+' result lacks '+key)}
  }
  return sent.length;
}

async function codexChecks(a){
  const realProject=realpathSync(project);
  const base={jobId:'JOB-CX',projectRoot:project,harness:'codex',prompt:'add sum',allowedTools:[]};
  const started=ok(await a.request('session.start',base));
  const sessionId=started.sessionId;
  assert.equal(started.state,'running');assert.equal(started.capabilities.supportsResume,true);assert.equal(started.capabilities.supportsInterrupt,true);assert.equal(started.capabilities.supportsInteractiveApproval,false);
  ok(await a.request('session.subscribe',{sessionId,afterSeq:0}));
  const first=await resultAfter(a,0);
  assert.equal(first.data.status,'completed');assert.equal(first.data.text,'done: add sum');assert.deepEqual(first.data.usage,{inputTokens:3,outputTokens:2,totalTokens:5});
  assert.deepEqual(turnTypes(a,0,first.seq),['message','tool','command_output','tool','command_output','message','result']);
  const [shell,shellOut,patch]=a.events.filter(e=>e.type!=='message').map(e=>e.data);
  assert.deepEqual(shell,{name:'shell',id:'exec-1',input:{command:'git status',cwd:realProject}});
  assert.deepEqual(shellOut,{toolUseId:'exec-1',text:'nothing to commit',isError:false});
  assert.deepEqual(patch,{name:'apply_patch',id:'patch-1',input:{paths:['sum.js']}});
  const [threadId]=Object.keys(JSON.parse(readFileSync(join(codexState,'threads.json'),'utf8')));
  const listed=ok(await a.request('session.list')).sessions.find(s=>s.sessionId===sessionId);
  assert.equal(listed.providerSessionId,threadId,'the thread id that arrived after start is persisted');
  const spawn=lines(join(codexState,'calls.jsonl'))[0];
  assert.deepEqual(spawn.args,['app-server']);assert.equal(spawn.cwd,realProject);assert.equal(spawn.codexHome,codexHome,'codex runs with the environment the app passes');
  const threadStart=lines(join(codexState,'in.jsonl')).find(m=>m.method==='thread/start');
  assert.deepEqual(threadStart.params,{cwd:started.projectRoot,sandbox:'workspace-write',approvalPolicy:'never'});

  ok(await a.request('session.send',{sessionId,prompt:'second'}));
  assert.equal((await resultAfter(a,first.seq)).data.text,'done: second');
  assert.equal(lines(join(codexState,'calls.jsonl')).length,1,'one app-server process serves every turn');

  let seq=a.events.at(-1).seq;
  ok(await a.request('session.send',{sessionId,prompt:'APPROVE'}));
  assert.equal((await resultAfter(a,seq)).data.text,'decision: decline','an approval request is declined, never granted');

  seq=a.events.at(-1).seq;
  ok(await a.request('session.send',{sessionId,prompt:'SLOW'}));
  await a.until(e=>e.seq>seq&&e.type==='message'&&e.data.text==='working');
  failsWith(await a.request('session.send',{sessionId,prompt:'overlap'}),'busy');
  let child=Number(readFileSync(join(codexState,'child.pid'),'utf8'));assert(alive(child));
  let t0=Date.now(),interrupted=ok(await a.request('session.interrupt',{sessionId}));
  assert.equal(interrupted.state,'interrupted');assert(Date.now()-t0<4500,'turn/interrupt is confirmed by the turn status, without waiting for signals');
  assert.equal(a.events.at(-1).data.status,'interrupted');
  assert(lines(join(codexState,'in.jsonl')).some(m=>m.method==='turn/interrupt'&&m.params.threadId===threadId));
  assert.equal(lines(join(codexState,'calls.jsonl')).length,1,'a protocol interrupt keeps the server');

  seq=a.events.at(-1).seq;
  ok(await a.request('session.send',{sessionId,prompt:'STUCK'}));
  await a.until(e=>e.seq>seq&&e.type==='message'&&e.data.text==='working');
  child=Number(readFileSync(join(codexState,'child.pid'),'utf8'));
  t0=Date.now();interrupted=ok(await a.request('session.interrupt',{sessionId}));
  assert.equal(interrupted.state,'interrupted');assert(Date.now()-t0>=4500,'an ignored turn/interrupt escalates to terminating the process group');
  await new Promise(r=>setTimeout(r,200));assert(!alive(child),'the whole process group was terminated');

  seq=a.events.at(-1).seq;
  ok(await a.request('session.send',{sessionId,prompt:'RECALL'}));
  assert.equal((await resultAfter(a,seq)).data.text,'first: add sum','a new server resumes the same thread');
  assert.equal(lines(join(codexState,'calls.jsonl')).length,2);
  assert.equal(lines(join(codexState,'in.jsonl')).filter(m=>m.method==='thread/resume').at(-1).params.threadId,threadId);

  seq=a.events.at(-1).seq;
  ok(await a.request('session.send',{sessionId,prompt:'FAIL'}));
  let failed=await resultAfter(a,seq);
  assert.equal(failed.data.status,'failed');assert(a.events.some(e=>e.seq>seq&&e.type==='error'&&e.data.message==='fake model failure'));

  seq=failed.seq;
  ok(await a.request('session.send',{sessionId,prompt:'CRASH'}));
  failed=await resultAfter(a,seq);
  assert.equal(failed.data.status,'failed');assert.equal(failed.data.exitCode,3);assert(a.events.some(e=>e.seq>seq&&e.type==='error'&&e.data.message.includes('fake crash')));

  // A thread the server cannot resume fails the turn with its error; the session keeps that thread and never starts another.
  const threadsFile=join(codexState,'threads.json'),saved=readFileSync(threadsFile,'utf8');
  writeFileSync(threadsFile,'{}');
  seq=failed.seq;
  ok(await a.request('session.send',{sessionId,prompt:'lost'}));
  failed=await resultAfter(a,seq);
  assert.equal(failed.data.status,'failed');assert(a.events.some(e=>e.seq>seq&&e.type==='error'&&e.data.message==='thread not found: '+threadId));
  const starts=lines(join(codexState,'in.jsonl')).filter(m=>m.method==='thread/start').length;
  writeFileSync(threadsFile,saved);
  await new Promise(r=>setTimeout(r,500));
  seq=failed.seq;
  ok(await a.request('session.send',{sessionId,prompt:'RECALL'}));
  failed=await resultAfter(a,seq);
  assert.equal(failed.data.text,'first: add sum','the next turn resumes the same thread');
  assert.equal(lines(join(codexState,'in.jsonl')).filter(m=>m.method==='thread/start').length,starts);
  assert.equal(ok(await a.request('session.list')).sessions.find(s=>s.sessionId===sessionId).providerSessionId,threadId);
  return {sessionId,threadId,lastSeq:failed.seq};
}

async function piChecks(a){
  const realProject=realpathSync(project);
  const base={jobId:'JOB-PI',projectRoot:project,harness:'pi',prompt:'add sum',allowedTools:['Read','Edit','Bash(node --test*)']};
  failsWith(await a.request('session.start',{...base,allowedTools:[]}),'tools_unenforceable');
  failsWith(await a.request('session.start',{...base,allowedTools:['Bash(node --test*)','Grep']}),'tools_unenforceable');
  assert.equal(lines(join(piState,'calls.jsonl')).length,0,'pi never starts when its tools cannot be limited');
  const started=ok(await a.request('session.start',base));
  const sessionDir=join(started.projectRoot,'.islands-pi');
  const sessionId=started.sessionId;assert.equal(started.capabilities.supportsResume,true);assert.equal(started.capabilities.supportsInterrupt,true);
  ok(await a.request('session.subscribe',{sessionId,afterSeq:0}));
  const first=await resultAfter(a,0);
  assert.equal(first.data.status,'completed');assert.equal(first.data.text,'done: add sum');
  assert.deepEqual(turnTypes(a,0,first.seq),['tool','command_output','message','result']);
  assert.deepEqual(a.events[0].data,{name:'read',id:'p1',input:{path:'README.md'}});
  assert.deepEqual(a.events[1].data,{toolUseId:'p1',text:'file contents',isError:false});
  const piSession=readFileSync(join(sessionDir,'latest'),'utf8');
  assert.equal(ok(await a.request('session.list')).sessions.find(s=>s.sessionId===sessionId).providerSessionId,piSession);
  assert.deepEqual(lines(join(piState,'calls.jsonl'))[0],{args:['--mode','rpc','--session-dir',sessionDir,'--tools','read,edit'],cwd:realProject},'a scoped Bash pattern does not enable bash');

  ok(await a.request('session.send',{sessionId,prompt:'second'}));
  assert.equal((await resultAfter(a,first.seq)).data.text,'done: second');
  assert.equal(lines(join(piState,'calls.jsonl')).length,1,'one pi process serves every turn');

  let seq=a.events.at(-1).seq;
  ok(await a.request('session.send',{sessionId,prompt:'SLOW'}));
  await a.until(e=>e.seq>seq&&e.type==='message'&&e.data.text==='working');
  failsWith(await a.request('session.send',{sessionId,prompt:'overlap'}),'busy');
  let t0=Date.now(),interrupted=ok(await a.request('session.interrupt',{sessionId}));
  assert.equal(interrupted.state,'interrupted');assert(Date.now()-t0<4500,'abort is confirmed by the aborted turn');
  assert(lines(join(piState,'in.jsonl')).some(c=>c.type==='abort'));

  seq=a.events.at(-1).seq;
  ok(await a.request('session.send',{sessionId,prompt:'STUCK'}));
  await a.until(e=>e.seq>seq&&e.type==='message'&&e.data.text==='working');
  const child=Number(readFileSync(join(piState,'child.pid'),'utf8'));
  t0=Date.now();interrupted=ok(await a.request('session.interrupt',{sessionId}));
  assert.equal(interrupted.state,'interrupted');assert(Date.now()-t0>=4500,'an ignored abort escalates to terminating the process group');
  await new Promise(r=>setTimeout(r,200));assert(!alive(child),'the whole process group was terminated');

  seq=a.events.at(-1).seq;
  ok(await a.request('session.send',{sessionId,prompt:'FAIL'}));
  let failed=await resultAfter(a,seq);
  assert.equal(failed.data.status,'failed');assert(a.events.some(e=>e.seq>seq&&e.type==='error'&&e.data.message==='fake provider failure'));
  assert.equal(lines(join(piState,'calls.jsonl')).at(-1).args.at(-1),'--continue','a relaunched pi reopens its session');

  seq=failed.seq;
  ok(await a.request('session.send',{sessionId,prompt:'CRASH'}));
  failed=await resultAfter(a,seq);
  assert.equal(failed.data.status,'failed');assert.equal(failed.data.exitCode,3);assert(a.events.some(e=>e.seq>seq&&e.type==='error'&&e.data.message.includes('fake crash')));
  return {sessionId,piSession,lastSeq:failed.seq};
}

async function resumesAfterRestart(b,{sessionId,provider,lastSeq,jobId}){
  const restored=ok(await b.request('session.list')).sessions.find(s=>s.sessionId===sessionId);
  assert.equal(restored.state,'detached');assert.equal(restored.providerSessionId,provider);assert.equal(restored.jobId,jobId);assert.equal(restored.seq,lastSeq);
  failsWith(await b.request('session.send',{sessionId,prompt:'too early'}),'not_resumed');
  const resumed=ok(await b.request('session.resume',{sessionId}));
  assert.equal(resumed.state,'idle');assert.equal(resumed.providerSessionId,provider);
  ok(await b.request('session.subscribe',{sessionId,afterSeq:lastSeq}));
  ok(await b.request('session.send',{sessionId,prompt:'RECALL'}));
  const recalled=await b.until(e=>e.sessionId===sessionId&&e.type==='result'&&e.seq>lastSeq);
  assert.equal(recalled.data.text,'first: add sum','the resumed conversation remembers its first turn');
  assert.equal(ok(await b.request('session.list')).sessions.find(s=>s.sessionId===sessionId).providerSessionId,provider);
  assert.equal(ok(await b.request('session.close',{sessionId})).state,'closed');
}

let server;
try{
  execFileSync('swiftc',['-swift-version','5','native/ManagedSession.swift','native/CodexAdapter.swift','native/PiAdapter.swift','native/Control.swift','tests/ControlServerMain.swift','-o',binary,'-lsqlite3'],{stdio:'pipe'});
  server=await startServer();
  const health=ok(await client().request('health'));
  assert.deepEqual(health.harnesses,{'claude-code':'missing',codex:'available',pi:'available'});

  const a=client(),codex=await codexChecks(a);a.close();
  const messages=checkCodexProtocol();
  console.log('PASS codex adapter: app-server thread/turn lifecycle, normalized events, usage, declined approvals, turn/interrupt, group-kill fallback, thread resume, failures; '+messages+' messages match the pinned protocol');
  const p=client(),pi=await piChecks(p);p.close();
  // A bare Bash grants pi's whole bash tool (another project, so its session-dir stays separate).
  const bashProject=join(root,'bash-demo');mkdirSync(bashProject);
  const q=client(),bash=ok(await q.request('session.start',{jobId:'JOB-PI2',projectRoot:bashProject,harness:'pi',prompt:'add sum',allowedTools:['Bash','read']}));
  ok(await q.request('session.subscribe',{sessionId:bash.sessionId,afterSeq:0}));await resultAfter(q,0);
  assert.deepEqual(lines(join(piState,'calls.jsonl')).at(-1).args.slice(-2),['--tools','bash,read']);
  ok(await q.request('session.close',{sessionId:bash.sessionId}));q.close();
  console.log('PASS pi adapter: rpc start, --tools from allowedTools, tools_unenforceable, normalized events, send, abort interrupt, group-kill fallback, failures, session-dir continue');

  await stopServer(server);
  server=await startServer();
  const b=client();
  await resumesAfterRestart(b,{sessionId:codex.sessionId,provider:codex.threadId,lastSeq:codex.lastSeq,jobId:'JOB-CX'});
  assert.equal(lines(join(codexState,'in.jsonl')).filter(m=>m.method==='thread/resume').at(-1).params.threadId,codex.threadId);
  await resumesAfterRestart(b,{sessionId:pi.sessionId,provider:pi.piSession,lastSeq:pi.lastSeq,jobId:'JOB-PI'});
  assert.equal(lines(join(piState,'calls.jsonl')).at(-1).args.at(-1),'--continue');
  checkCodexProtocol();
  b.close();
  console.log('PASS codex and pi resume after restart: detached, same provider session id, conversation memory');
  await stopServer(server);server=null;

  for(const call of [...lines(join(codexState,'calls.jsonl')),...lines(join(piState,'calls.jsonl'))])assert(!call.args.some(x=>x.includes('dangerously')||x.includes('bypass')));

  // Without the binaries both harnesses are reported missing and refused.
  server=await startServer({AI_CODEX_BIN:join(root,'absent'),AI_PI_BIN:join(root,'absent')});
  const c=client();
  const missing=ok(await c.request('health')).harnesses;
  assert.equal(missing.pi,'missing');assert.equal(missing.codex,'missing');
  failsWith(await c.request('session.start',{jobId:'JOB-PI',projectRoot:project,harness:'pi',prompt:'x',allowedTools:[]}),'harness_unavailable');
  failsWith(await c.request('session.start',{jobId:'JOB-CX',projectRoot:project,harness:'codex',prompt:'x',allowedTools:[]}),'harness_unavailable');
  c.close();
  console.log('PASS missing harnesses: health reports pi and codex missing, session.start returns harness_unavailable');
}finally{
  if(server)await stopServer(server);
  rmSync(root,{recursive:true,force:true});
}
