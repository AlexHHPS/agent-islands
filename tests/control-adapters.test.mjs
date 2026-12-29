import {spawn,execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,rmSync,readFileSync,writeFileSync,realpathSync,existsSync} from 'node:fs';
import {createConnection} from 'node:net';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import assert from 'node:assert/strict';

// Managed codex, pi, vibe and hermes sessions over the control socket, against tests/fixtures/fake-codex, fake-pi, fake-vibe and fake-hermes.
const root=mkdtempSync(join(tmpdir(),'islands-adapters-'));
const dir=join(root,'control'),db=join(root,'sessions.sqlite'),codexState=join(root,'codex'),piState=join(root,'pi'),codexHome=join(root,'codex-home'),project=join(root,'factory-demo');
const vibeState=join(root,'vibe'),hermesState=join(root,'hermes');
for(const d of [codexState,piState,vibeState,hermesState,codexHome,project])mkdirSync(d);
const binary=join(root,'control-server');
const env={...process.env,AI_CONTROL_DIR:dir,AI_CONTROL_DB:db,AI_CLAUDE_BIN:'',AI_CODEX_BIN:resolve('tests/fixtures/fake-codex'),AI_PI_BIN:resolve('tests/fixtures/fake-pi'),FAKE_CODEX_STATE:codexState,FAKE_PI_STATE:piState,CODEX_HOME:codexHome,
  AI_PERPLEXITY_BIN:resolve('tests/fixtures/fake-perplexity'),
  AI_PROFILES:JSON.stringify([{id:'perplexity',name:'Perplexity',harness:'perplexity',executable:resolve('tests/fixtures/fake-perplexity'),configRoot:root}]),
  AI_VIBE_BIN:resolve('tests/fixtures/fake-vibe'),AI_HERMES_BIN:resolve('tests/fixtures/fake-hermes'),FAKE_VIBE_STATE:vibeState,FAKE_HERMES_STATE:hermesState};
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
  // A bare Bash is the open terminal: Codex has no tool list, so it lifts the sandbox instead.
  const open=ok(await a.request('session.start',{...base,jobId:'JOB-CX-OPEN',allowedTools:['Read','Bash']}));
  const threadStarts=()=>lines(join(codexState,'in.jsonl')).filter(m=>m.method==='thread/start');
  for(let i=0;i<100&&threadStarts().length===starts;i++)await new Promise(r=>setTimeout(r,100));
  assert.deepEqual(threadStarts().at(-1).params,{cwd:open.projectRoot,sandbox:'danger-full-access',approvalPolicy:'never'});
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

async function vibeChecks(a){
  const realProject=realpathSync(project);
  const base={jobId:'JOB-VB',projectRoot:project,harness:'vibe',prompt:'add sum',allowedTools:['Read','Edit','Write','Bash(node --test*)']};
  failsWith(await a.request('session.start',{...base,allowedTools:[]}),'tools_unenforceable');
  failsWith(await a.request('session.start',{...base,allowedTools:['Bash(node --test*)','WebFetch']}),'tools_unenforceable');
  assert.equal(lines(join(vibeState,'calls.jsonl')).length,0,'vibe never starts when its tools cannot be limited');
  const started=ok(await a.request('session.start',base));
  const sessionId=started.sessionId,provider=started.providerSessionId;
  assert.match(provider,/^[0-9a-f-]{36}$/);assert.equal(started.capabilities.supportsResume,true);assert.equal(started.capabilities.supportsInterrupt,true);assert.equal(started.capabilities.supportsInteractiveApproval,false);
  ok(await a.request('session.subscribe',{sessionId,afterSeq:0}));
  const first=await resultAfter(a,0);
  assert.equal(first.data.status,'completed');assert.equal(first.data.text,'done: add sum');assert.equal(first.data.exitCode,0);
  assert.deepEqual(turnTypes(a,0,first.seq),['tool','command_output','message','result']);
  assert.deepEqual(a.events[0].data,{name:'file_system.read_file',id:'v1',input:{filePath:'README.md'}});
  assert.deepEqual(a.events[1].data,{toolUseId:'v1',text:'file contents',isError:false});
  const tools=['--enabled-tools','read_file','--enabled-tools','grep','--enabled-tools','edit','--enabled-tools','write_file'];
  let call=lines(join(vibeState,'calls.jsonl'))[0];
  assert.deepEqual(call.args,['-p','--output','streaming','--workdir',started.projectRoot,'--session-id',provider,'--auto-approve',...tools],'a scoped Bash pattern does not enable bash');
  assert.equal(call.cwd,realProject);assert.equal(call.prompt,'add sum','the prompt goes through stdin');

  ok(await a.request('session.send',{sessionId,prompt:'second'}));
  assert.equal((await resultAfter(a,first.seq)).data.text,'done: second');
  call=lines(join(vibeState,'calls.jsonl')).at(-1);
  assert.deepEqual(call.args.slice(5,7),['--resume',provider],'a follow-up turn resumes the same Vibe session');assert.deepEqual(call.args.slice(7),['--auto-approve',...tools]);

  let seq=a.events.at(-1).seq;
  ok(await a.request('session.send',{sessionId,prompt:'SLOW'}));
  await a.until(e=>e.seq>seq&&e.type==='message'&&e.data.text==='working');
  failsWith(await a.request('session.send',{sessionId,prompt:'overlap'}),'busy');
  let child=Number(readFileSync(join(vibeState,'child.pid'),'utf8'));assert(alive(child));
  let t0=Date.now(),interrupted=ok(await a.request('session.interrupt',{sessionId}));
  assert.equal(interrupted.state,'interrupted');assert.equal(interrupted.exitCode,3,'Vibe answers SIGINT by exiting 3');assert(Date.now()-t0<4500,'the exit confirms the interrupt without escalating');
  assert.deepEqual(a.events.filter(e=>e.seq>seq).map(e=>[e.type,e.data.status??e.data.isError??null]).slice(-3),[['tool',null],['command_output',true],['result','interrupted']],'the cancelled tool call is reported');
  await new Promise(r=>setTimeout(r,200));assert(!alive(child));

  seq=a.events.at(-1).seq;
  ok(await a.request('session.send',{sessionId,prompt:'STUCK'}));
  await a.until(e=>e.seq>seq&&e.type==='message'&&e.data.text==='working');
  child=Number(readFileSync(join(vibeState,'child.pid'),'utf8'));
  t0=Date.now();interrupted=ok(await a.request('session.interrupt',{sessionId}));
  assert.equal(interrupted.state,'interrupted');assert.equal(interrupted.exitCode,143);assert(Date.now()-t0>=4500,'an ignored SIGINT escalates to terminating the process group');
  await new Promise(r=>setTimeout(r,200));assert(!alive(child),'the whole process group was terminated');

  seq=a.events.at(-1).seq;
  ok(await a.request('session.send',{sessionId,prompt:'FAIL'}));
  let failed=await resultAfter(a,seq);
  assert.equal(failed.data.status,'failed');assert.equal(failed.data.exitCode,1);assert(a.events.some(e=>e.seq>seq&&e.type==='error'&&e.data.message.includes('fake model failure')));

  seq=failed.seq;
  ok(await a.request('session.send',{sessionId,prompt:'CRASH'}));
  failed=await resultAfter(a,seq);
  assert.equal(failed.data.status,'failed');assert.equal(failed.data.exitCode,3);assert(a.events.some(e=>e.seq>seq&&e.type==='error'&&e.data.message.includes('fake crash')));
  return {sessionId,provider,lastSeq:failed.seq};
}

async function hermesChecks(a){
  const realProject=realpathSync(project),header='Task for this working directory (plain text, never a chat command):\n\n';
  const base={jobId:'JOB-HM',projectRoot:project,harness:'hermes',prompt:'add sum',allowedTools:['Read','Edit','Write','Bash(node --test*)']};
  failsWith(await a.request('session.start',{...base,allowedTools:[]}),'tools_unenforceable');
  failsWith(await a.request('session.start',{...base,allowedTools:['Bash(node --test*)','agent_islands_factory','messaging','hermes-cli']}),'tools_unenforceable');
  assert.equal(lines(join(hermesState,'calls.jsonl')).length,0,'hermes never starts when its toolsets cannot be limited');
  const started=ok(await a.request('session.start',base));
  const sessionId=started.sessionId;
  assert.equal(started.providerSessionId,null,'Hermes names its session when the first turn ends');assert.equal(started.capabilities.supportsResume,true);assert.equal(started.capabilities.supportsInterrupt,true);
  ok(await a.request('session.subscribe',{sessionId,afterSeq:0}));
  const first=await resultAfter(a,0);
  assert.equal(first.data.status,'completed');assert.equal(first.data.text,'done: add sum');assert.equal(first.data.exitCode,0);
  assert.deepEqual(turnTypes(a,0,first.seq),['message','result']);assert.deepEqual(a.events[0].data,{role:'assistant',text:'done: add sum'});
  const provider=ok(await a.request('session.list')).sessions.find(s=>s.sessionId===sessionId).providerSessionId;
  assert.match(provider,/^local-[0-9a-f]{16}$/,'the session id read from stderr is persisted');
  const launch=['chat','-Q','--query-file','-','--in',started.projectRoot,'-t','file','--yolo','--source','tool'];
  let call=lines(join(hermesState,'calls.jsonl'))[0];
  assert.deepEqual(call.args,launch,'a scoped Bash pattern does not enable the terminal toolset');
  assert.equal(call.cwd,realProject);assert.equal(call.query,header+'add sum','the prompt goes through stdin behind the fixed first line');

  // A prompt that looks like a gateway command reaches the model as text: it never runs as /cancel, /accept or /jobs.
  ok(await a.request('session.send',{sessionId,prompt:'/cancel JOB-1'}));
  assert.equal((await resultAfter(a,first.seq)).data.text,'done: /cancel JOB-1');
  call=lines(join(hermesState,'calls.jsonl')).at(-1);
  assert.deepEqual(call.args,[...launch,'--resume',provider],'a follow-up turn resumes the same Hermes session with the flags it was created with');
  assert(!existsSync(join(hermesState,'commands.jsonl')),'no query started with a slash');

  let seq=a.events.at(-1).seq;
  ok(await a.request('session.send',{sessionId,prompt:'SLOW'}));
  await new Promise(r=>setTimeout(r,600));
  failsWith(await a.request('session.send',{sessionId,prompt:'overlap'}),'busy');
  let child=Number(readFileSync(join(hermesState,'child.pid'),'utf8'));assert(alive(child));
  let t0=Date.now(),interrupted=ok(await a.request('session.interrupt',{sessionId}));
  assert.equal(interrupted.state,'interrupted');assert.equal(interrupted.exitCode,130);assert(Date.now()-t0<4500,'SIGINT is answered by the client itself');
  assert.deepEqual(lines(join(hermesState,'interrupts.jsonl')),[{sessionId:provider}],'the client was asked to interrupt the turn in the gateway, not killed');
  assert.equal(a.events.at(-1).data.status,'interrupted');

  // Closing mid-turn also interrupts the gateway turn before the client goes away.
  const closing=ok(await a.request('session.start',{...base,jobId:'JOB-HM2',prompt:'SLOW'})).sessionId;
  await new Promise(r=>setTimeout(r,600));
  assert.equal(ok(await a.request('session.close',{sessionId:closing})).state,'closed');
  assert.equal(lines(join(hermesState,'interrupts.jsonl')).length,2);

  seq=a.events.at(-1).seq;
  ok(await a.request('session.send',{sessionId,prompt:'STUCK'}));
  await new Promise(r=>setTimeout(r,600));
  child=Number(readFileSync(join(hermesState,'child.pid'),'utf8'));const stuck=Number(readFileSync(join(hermesState,'client.pid'),'utf8'));
  t0=Date.now();interrupted=ok(await a.request('session.interrupt',{sessionId}));
  assert.equal(interrupted.state,'interrupted');assert.equal(interrupted.exitCode,143);assert(Date.now()-t0>=7500,'a client that ignores SIGINT has its process group terminated 8 s later');
  await new Promise(r=>setTimeout(r,200));assert(!alive(child)&&!alive(stuck),'the whole process group was terminated');

  seq=a.events.at(-1).seq;
  ok(await a.request('session.send',{sessionId,prompt:'FAIL'}));
  let failed=await resultAfter(a,seq);
  assert.equal(failed.data.status,'failed');assert.equal(failed.data.exitCode,1);assert(a.events.some(e=>e.seq>seq&&e.type==='error'&&e.data.message.includes('fake provider failure')));

  seq=failed.seq;
  ok(await a.request('session.send',{sessionId,prompt:'CRASH'}));
  failed=await resultAfter(a,seq);
  assert.equal(failed.data.status,'failed');assert.equal(failed.data.exitCode,3);assert(a.events.some(e=>e.seq>seq&&e.type==='error'&&e.data.message.includes('fake crash')));
  assert.equal(ok(await a.request('session.list')).sessions.find(s=>s.sessionId===sessionId).providerSessionId,provider);

  // A first turn whose client died before naming its session is never followed by a silent new conversation.
  const lost=ok(await a.request('session.start',{...base,jobId:'JOB-HM3',prompt:'CRASH'})).sessionId;
  ok(await a.request('session.subscribe',{sessionId:lost,afterSeq:0}));
  await a.until(e=>e.sessionId===lost&&e.type==='result');
  failsWith(await a.request('session.send',{sessionId:lost,prompt:'again'}),'not_resumable');
  ok(await a.request('session.close',{sessionId:lost}));

  // A bare Bash adds the terminal toolset; nothing else can ever be named.
  const wide=ok(await a.request('session.start',{...base,jobId:'JOB-HM4',allowedTools:['Bash','Read','Grep','agent_islands_factory']})).sessionId;
  ok(await a.request('session.subscribe',{sessionId:wide,afterSeq:0}));
  await a.until(e=>e.sessionId===wide&&e.type==='result');
  assert.deepEqual(lines(join(hermesState,'calls.jsonl')).at(-1).args.slice(6,8),['-t','terminal,file']);
  ok(await a.request('session.close',{sessionId:wide}));
  for(const c of lines(join(hermesState,'calls.jsonl'))){
    assert(['file','terminal,file'].includes(c.args[c.args.indexOf('-t')+1]),'only the file and terminal toolsets are ever requested');
    assert(c.query.startsWith(header),'every query starts with the fixed first line');assert.equal(c.args[c.args.indexOf('--source')+1],'tool');
  }
  return {sessionId,provider,lastSeq:failed.seq};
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
  execFileSync('swiftc',['-swift-version','5','native/ManagedSession.swift','native/CodexAdapter.swift','native/PiAdapter.swift','native/VibeAdapter.swift','native/PerplexityAdapter.swift','native/HermesAdapter.swift','native/Control.swift','tests/ControlServerMain.swift','-o',binary,'-lsqlite3'],{stdio:'pipe'});
  server=await startServer();
  const health=ok(await client().request('health'));
  assert.deepEqual(health.harnesses,{'claude-code':'missing',codex:'available',pi:'available',vibe:'available',hermes:'available',perplexity:'available'});

  for(const [prompt,reason] of [['sum'],['wait'],['6',/not enabled/],['8',/update required/],['9',/spending limit/],['124',/timeout/]]){
    const c=client();
    const {sessionId}=ok(await c.request('session.start',{jobId:'JOB-PX',projectRoot:project,harness:'perplexity',profile:'perplexity',prompt,allowedTools:['Read']}));
    ok(await c.request('session.subscribe',{sessionId,afterSeq:0}));
    if(prompt==='wait'){
      await c.until(e=>e.type==='tool');
      ok(await c.request('session.interrupt',{sessionId}));
    }
    const {data}=await resultAfter(c,0);
    if(reason){
      assert.equal(data.status,'failed');assert.equal(data.exitCode,Number(prompt));
      assert.match(c.events.find(e=>e.type==='error').data.message,reason);
    }else if(prompt==='wait'){
      assert.equal(data.status,'interrupted');assert.equal(data.exitCode,130);
    }else{
      assert.equal(data.status,'completed');assert.equal(data.text,'done: sum');
      assert.deepEqual(data.usage,{credits:42.5,turn_credits:12,estimated:true,stable:true});
      assert.deepEqual(c.events.map(e=>e.type),['tool','command_output','message','result']);
      // A second prompt continues the same Perplexity session, and the profile's own PPLX_HOME reaches the CLI.
      const first=c.events.at(-1).seq;
      ok(await c.request('session.send',{sessionId,prompt:'again'}));
      const second=await resultAfter(c,first);
      assert.equal(second.data.text,'resumed: again');
      ok(await c.request('session.send',{sessionId,prompt:'home'}));
      assert.equal((await resultAfter(c,second.seq)).data.text,root);
    }
    ok(await c.request('session.close',{sessionId}));c.close();
  }
  console.log('PASS Perplexity profile home, stdin, headless flags, session resume, tools, turn credits, interrupt and exit codes');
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

  const v=client(),vibe=await vibeChecks(v);v.close();
  console.log('PASS vibe adapter: one process per turn, --enabled-tools from allowedTools, tools_unenforceable, normalized events, --resume send, SIGINT interrupt, group-kill fallback, failures');
  const h=client(),hermes=await hermesChecks(h);h.close();
  console.log('PASS hermes adapter: one client per turn, only file/terminal toolsets, tools_unenforceable, prompts never run as gateway commands, --resume send, SIGINT interrupt reaches the gateway, group-kill fallback, failures');

  await stopServer(server);
  server=await startServer();
  const b=client();
  await resumesAfterRestart(b,{sessionId:codex.sessionId,provider:codex.threadId,lastSeq:codex.lastSeq,jobId:'JOB-CX'});
  assert.equal(lines(join(codexState,'in.jsonl')).filter(m=>m.method==='thread/resume').at(-1).params.threadId,codex.threadId);
  await resumesAfterRestart(b,{sessionId:pi.sessionId,provider:pi.piSession,lastSeq:pi.lastSeq,jobId:'JOB-PI'});
  assert.equal(lines(join(piState,'calls.jsonl')).at(-1).args.at(-1),'--continue');
  checkCodexProtocol();
  await resumesAfterRestart(b,{sessionId:vibe.sessionId,provider:vibe.provider,lastSeq:vibe.lastSeq,jobId:'JOB-VB'});
  assert.deepEqual(lines(join(vibeState,'calls.jsonl')).at(-1).args.slice(5,7),['--resume',vibe.provider]);
  await resumesAfterRestart(b,{sessionId:hermes.sessionId,provider:hermes.provider,lastSeq:hermes.lastSeq,jobId:'JOB-HM'});
  assert.deepEqual(lines(join(hermesState,'calls.jsonl')).at(-1).args.slice(-4),['--source','tool','--resume',hermes.provider]);
  b.close();
  console.log('PASS codex, pi, vibe and hermes resume after restart: detached, same provider session id, conversation memory');
  await stopServer(server);server=null;

  for(const call of [...lines(join(codexState,'calls.jsonl')),...lines(join(piState,'calls.jsonl')),...lines(join(vibeState,'calls.jsonl')),...lines(join(hermesState,'calls.jsonl'))])assert(!call.args.some(x=>x.includes('dangerously')||x.includes('bypass')));

  for(const settings of [{AI_PERPLEXITY_TIMEOUT:''},{AI_PERPLEXITY_TIMEOUT:'0m'}]){
    server=await startServer(settings);
    const guardClient=client();
    failsWith(await guardClient.request('session.start',{jobId:'JOB-PX',projectRoot:project,harness:'perplexity',prompt:'sum',allowedTools:['Read']}),'invalid_request');
    guardClient.close();
    await stopServer(server);server=null;
  }

  // Without the binaries the harnesses are reported missing and refused.
  server=await startServer({AI_CODEX_BIN:join(root,'absent'),AI_PI_BIN:join(root,'absent'),AI_VIBE_BIN:join(root,'absent'),AI_HERMES_BIN:'',AI_PERPLEXITY_BIN:''});
  const c=client();
  const missing=ok(await c.request('health')).harnesses;
  assert.equal(missing.pi,'missing');assert.equal(missing.codex,'missing');
  failsWith(await c.request('session.start',{jobId:'JOB-PI',projectRoot:project,harness:'pi',prompt:'x',allowedTools:[]}),'harness_unavailable');
  failsWith(await c.request('session.start',{jobId:'JOB-CX',projectRoot:project,harness:'codex',prompt:'x',allowedTools:[]}),'harness_unavailable');
  for(const harness of ['vibe','hermes','perplexity']){assert.equal(missing[harness],'missing');failsWith(await c.request('session.start',{jobId:'JOB-X',projectRoot:project,harness,prompt:'x',allowedTools:['Read']}),'harness_unavailable')}
  c.close();
  console.log('PASS missing harnesses: health reports pi, codex, vibe and hermes missing, session.start returns harness_unavailable');
}finally{
  if(server)await stopServer(server);
  rmSync(root,{recursive:true,force:true});
}
