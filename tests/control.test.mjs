import {spawn,execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,rmSync,statSync,readFileSync,realpathSync} from 'node:fs';
import {createConnection} from 'node:net';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import assert from 'node:assert/strict';

const root=mkdtempSync(join(tmpdir(),'islands-control-'));
const dir=join(root,'control'),db=join(root,'sessions.sqlite'),state=join(root,'fake'),project=join(root,'factory-demo');
mkdirSync(state);mkdirSync(project);
const binary=join(root,'control-server');
const env={...process.env,AGENT_ISLANDS_PROFILE:undefined,AI_CONTROL_DIR:dir,AI_CONTROL_DB:db,AI_CLAUDE_BIN:resolve('tests/fixtures/fake-claude'),FAKE_CLAUDE_STATE:state};
const calls=()=>readFileSync(join(state,'calls.jsonl'),'utf8').trim().split('\n').map(l=>JSON.parse(l));
const alive=pid=>{try{process.kill(pid,0);return true}catch{return false}};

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

let server;
try{
  execFileSync('swiftc',['-swift-version','5','native/ManagedSession.swift','native/CodexAdapter.swift','native/PiAdapter.swift','native/VibeAdapter.swift','native/PerplexityAdapter.swift','native/HermesAdapter.swift','native/Control.swift','tests/ControlServerMain.swift','-o',binary,'-lsqlite3'],{stdio:'pipe'});
  server=await startServer();
  assert.equal(statSync(dir).mode&0o777,0o700,'control directory is private');
  assert.equal(statSync(join(dir,'control.sock')).mode&0o777,0o600,'control socket is private');
  await assert.rejects(startServer(),/already serving/,'a second app instance must not take over a live socket');

  const a=client();
  const health=ok(await a.request('health'));
  assert.deepEqual(health.harnesses,{'claude-code':'available',codex:'missing',pi:'missing',vibe:'missing',hermes:'missing',perplexity:'missing'});
  assert.equal(health.protocol,1);assert.equal(typeof health.version,'string');assert.equal(health.sessions,0);
  failsWith(await a.request('nope'),'unknown_op');
  const base={jobId:'JOB-1',projectRoot:project,harness:'claude-code',prompt:'add sum',allowedTools:['Read','Bash(git status:*)']};
  for(const harness of ['pi','vibe','hermes'])failsWith(await a.request('session.start',{...base,harness}),'harness_unavailable');
  failsWith(await a.request('session.start',{...base,harness:'shell'}),'invalid_request');
  failsWith(await a.request('session.start',{...base,allowedTools:['--dangerously-skip-permissions']}),'invalid_request');
  failsWith(await a.request('session.start',{...base,projectRoot:join(root,'missing')}),'invalid_request');
  failsWith(await a.request('session.start',{...base,jobId:'../x'}),'invalid_request');

  const started=ok(await a.request('session.start',base));
  const sessionId=started.sessionId,provider=started.providerSessionId;
  assert.match(provider,/^[0-9a-f-]{36}$/);assert.equal(started.state,'running');assert.equal(started.capabilities.supportsResume,true);
  ok(await a.request('session.subscribe',{sessionId,afterSeq:0}));
  const first=await a.until(e=>e.type==='result');
  assert.equal(first.data.status,'completed');assert.equal(first.data.text,'done: add sum');
  assert.deepEqual(a.events.map(e=>e.type),['message','tool','command_output','usage_limits','result']);
  assert.deepEqual(a.events.map(e=>e.seq),[1,2,3,4,5]);
  assert.equal(a.events[3].data.windows.five_hour.utilization,0.25,'the account windows Claude Code reports reach the subscriber');
  for(const e of a.events){assert.equal(e.event,'session.event');assert.equal(e.sessionId,sessionId);assert.equal(typeof e.ts,'number')}
  let call=calls().at(-1);
  assert.deepEqual(call.args,['-p','--output-format','stream-json','--verbose','--session-id',provider,'--permission-mode','dontAsk','--allowedTools','Read','Bash(git status:*)']);
  assert.equal(call.cwd,realpathSync(project));assert.equal(call.prompt,'add sum');

  const late=client();ok(await late.request('session.subscribe',{sessionId,afterSeq:2}));
  await late.until(e=>e.seq===5);assert.deepEqual(late.events.map(e=>e.seq),[3,4,5],'replay starts after afterSeq');

  ok(await a.request('session.send',{sessionId,prompt:'second'}));
  assert.equal((await a.until(e=>e.type==='result'&&e.seq>5)).data.status,'completed');
  assert.deepEqual(calls().at(-1).args.slice(4,6),['--resume',provider]);

  ok(await a.request('session.send',{sessionId,prompt:'SLOW'}));
  await a.until(e=>e.type==='message'&&e.data.text==='working');
  failsWith(await a.request('session.send',{sessionId,prompt:'overlap'}),'busy');
  const child=Number(readFileSync(join(state,'child.pid'),'utf8'));assert(alive(child));
  const t0=Date.now();const interrupted=ok(await a.request('session.interrupt',{sessionId}));const waited=Date.now()-t0;
  assert.equal(interrupted.state,'interrupted');assert.equal(interrupted.exitCode,143,'SIGINT was ignored, so SIGTERM ended the process');
  assert(waited>=4500,'interrupt is confirmed only once the process exits ('+waited+' ms)');
  await new Promise(r=>setTimeout(r,200));assert(!alive(child),'the whole process group was signalled');
  failsWith(await a.request('session.interrupt',{sessionId}),'not_running');

  ok(await a.request('session.send',{sessionId,prompt:'FAIL'}));
  const failed=await a.until(e=>e.type==='result'&&e.data.status==='failed');
  assert.equal(failed.data.exitCode,3);assert(a.events.some(e=>e.type==='error'&&e.data.message.includes('fake failure')));
  a.close();late.close();

  await stopServer(server);
  server=await startServer();
  const b=client();
  const restored=ok(await b.request('session.list')).sessions.find(s=>s.sessionId===sessionId);
  assert.equal(restored.state,'detached');assert.equal(restored.providerSessionId,provider);assert.equal(restored.jobId,'JOB-1');assert.equal(restored.seq,failed.seq);
  failsWith(await b.request('session.send',{sessionId,prompt:'too early'}),'not_resumed');
  const resumed=ok(await b.request('session.resume',{sessionId}));
  assert.equal(resumed.state,'idle');assert.equal(resumed.providerSessionId,provider);
  ok(await b.request('session.subscribe',{sessionId,afterSeq:restored.seq}));
  ok(await b.request('session.send',{sessionId,prompt:'after restart'}));
  assert.equal((await b.until(e=>e.type==='result')).data.status,'completed');
  assert.deepEqual(calls().at(-1).args.slice(4,6),['--resume',provider],'the same Claude conversation continues');
  assert.equal(ok(await b.request('session.close',{sessionId})).state,'closed');
  failsWith(await b.request('session.send',{sessionId,prompt:'x'}),'closed');
  assert.equal(ok(await b.request('health')).sessions,0);
  assert(!calls().some(c=>c.args.some(x=>x.includes('dangerously'))));
  assert(calls().every(c=>c.args.join(' ').includes('--permission-mode dontAsk')),'every turn denies tools outside the allowed list');

  // A harness that ignores SIGINT and SIGTERM is killed 5 s after SIGTERM; the exit still confirms the interrupt.
  const stubborn=ok(await b.request('session.start',{...base,prompt:'STUBBORN'})).sessionId;
  ok(await b.request('session.subscribe',{sessionId:stubborn,afterSeq:0}));
  await b.until(e=>e.sessionId===stubborn&&e.type==='message');
  let harness=Number(readFileSync(join(state,'harness.pid'),'utf8')),grandchild=Number(readFileSync(join(state,'child.pid'),'utf8'));
  let t1=Date.now();const killed=ok(await b.request('session.interrupt',{sessionId:stubborn}));
  assert.equal(killed.state,'interrupted');assert.equal(killed.exitCode,137,'SIGKILL ended the process');assert(Date.now()-t1>=9500,'SIGKILL comes 5 s after SIGTERM');
  await new Promise(r=>setTimeout(r,200));assert(!alive(harness)&&!alive(grandchild),'the whole process group was killed');

  // Closing mid-turn records the turn's result and still answers a pending interrupt.
  const closing=ok(await b.request('session.start',{...base,prompt:'SLOW'})).sessionId;
  ok(await b.request('session.subscribe',{sessionId:closing,afterSeq:0}));
  await b.until(e=>e.sessionId===closing&&e.type==='message');
  const [interruptReply,closeReply]=await Promise.all([b.request('session.interrupt',{sessionId:closing}),b.request('session.close',{sessionId:closing})]);
  assert.equal(ok(interruptReply).state,'interrupted');assert.equal(ok(interruptReply).exitCode,143);assert.equal(ok(closeReply).state,'closed');
  const replay=client();ok(await replay.request('session.subscribe',{sessionId:closing,afterSeq:0}));
  assert.equal((await replay.until(e=>e.type==='result')).data.status,'interrupted','the closed session keeps its final result');
  replay.close();
  b.close();

  // A harness left running by a crashed app is killed at the next launch, and its session reopens detached.
  const previous=readFileSync(join(state,'harness.pid'),'utf8'),d=client();
  const orphaned=ok(await d.request('session.start',{...base,prompt:'SLOW'})).sessionId;
  ok(await d.request('session.subscribe',{sessionId:orphaned,afterSeq:0}));
  await d.until(e=>e.sessionId===orphaned&&e.type==='message');d.close();
  assert.notEqual(readFileSync(join(state,'harness.pid'),'utf8'),previous);
  harness=Number(readFileSync(join(state,'harness.pid'),'utf8'));grandchild=Number(readFileSync(join(state,'child.pid'),'utf8'));
  server.process.removeAllListeners('exit');const crashed=new Promise(r=>server.process.once('exit',r));server.process.kill('SIGKILL');await crashed;
  assert(alive(harness),'the harness outlives a crashed server');
  server=await startServer();
  await new Promise(r=>setTimeout(r,300));
  assert(!alive(harness)&&!alive(grandchild),'the relaunched server killed the leftover harness group');
  const e=client();assert.equal(ok(await e.request('session.list')).sessions.find(s=>s.sessionId===orphaned).state,'detached');e.close();
  await stopServer(server);server=null;

  // A session started with a profile runs under that profile's configuration, also after a restart; without one nothing changes.
  const fakeClaude=resolve('tests/fixtures/fake-claude'),workRoot=join(root,'claude-work'),inherited=process.env.CLAUDE_CONFIG_DIR??null;
  const profile=(id,name,extra={})=>({id,name,harness:'claude',executable:fakeClaude,configRoot:join(root,id),...extra});
  const listed=[profile('claude','Claude Code',{defaultProfile:true}),profile('claude-work','Work'),profile('claude-off','Off',{enabled:false}),profile('codex-work','Codex work',{harness:'codex'})];
  server=await startServer({AI_PROFILES:JSON.stringify(listed)});
  const p=client();
  assert.deepEqual(ok(await p.request('health')).profiles,[{id:'claude',name:'Claude Code',harness:'claude-code'},{id:'claude-work',name:'Work',harness:'claude-code'},{id:'codex-work',name:'Codex work',harness:'codex'}]);
  const turn=async(c,sessionId,afterSeq=0)=>{const done=await c.until(e=>e.sessionId===sessionId&&e.type==='result'&&e.seq>afterSeq);assert.equal(done.data.status,'completed');return done};
  const startWith=async(c,extra)=>{const s=ok(await c.request('session.start',{...base,...extra}));ok(await c.request('session.subscribe',{sessionId:s.sessionId,afterSeq:0}));await turn(c,s.sessionId);return s};
  const plain=await startWith(p,{prompt:'no profile'});
  assert.equal(plain.profile,null);
  call=calls().at(-1);assert.equal(call.prompt,'no profile');assert.equal(call.configDir,inherited,'without a profile the harness keeps the default environment');assert.equal(call.profile,null);
  const work=await startWith(p,{prompt:'with profile',profile:'claude-work'});
  assert.equal(work.profile,'claude-work');
  call=calls().at(-1);assert.equal(call.prompt,'with profile');assert.equal(call.configDir,workRoot,'the chosen profile reaches the harness process');assert.equal(call.profile,'claude-work');
  await startWith(p,{prompt:'default profile',profile:'claude'});
  call=calls().at(-1);assert.equal(call.configDir,null,'the default profile uses the harness default configuration');assert.equal(call.profile,'claude');
  for(const id of ['claude-nope','claude-off','codex-work']){
    const refused=await p.request('session.start',{...base,profile:id});
    failsWith(refused,'profile_unavailable');assert.match(refused.error.message,new RegExp(id));
  }
  failsWith(await p.request('session.start',{...base,profile:'Not A Profile'}),'invalid_request');
  failsWith(await p.request('session.start',{...base,profile:7}),'invalid_request');
  for(const harness of ['pi','vibe','hermes'])failsWith(await p.request('session.start',{...base,harness,profile:'claude-work'}),'invalid_request');
  p.close();
  await stopServer(server);
  server=await startServer({AI_PROFILES:JSON.stringify(listed)});
  const q=client();
  const kept=ok(await q.request('session.list')).sessions.find(s=>s.sessionId===work.sessionId);
  assert.equal(kept.profile,'claude-work');assert.equal(kept.state,'detached');
  assert.equal(ok(await q.request('session.resume',{sessionId:work.sessionId})).profile,'claude-work');
  ok(await q.request('session.subscribe',{sessionId:work.sessionId,afterSeq:kept.seq}));
  ok(await q.request('session.send',{sessionId:work.sessionId,prompt:'after restart with profile'}));
  await turn(q,work.sessionId,kept.seq);
  call=calls().at(-1);assert.equal(call.prompt,'after restart with profile');assert.equal(call.configDir,workRoot,'a resumed session keeps its profile');
  q.close();
  await stopServer(server);
  server=await startServer({AI_PROFILES:JSON.stringify(listed.filter(x=>x.id!=='claude-work'))});
  const gone=client();
  failsWith(await gone.request('session.resume',{sessionId:work.sessionId}),'profile_unavailable');
  assert.equal(ok(await gone.request('session.resume',{sessionId:plain.sessionId})).profile,null,'a session without a profile resumes as before');
  gone.close();
  await stopServer(server);server=null;

  // A database from before profiles is upgraded in place and its sessions keep no profile.
  const oldDb=join(root,'old.sqlite');
  execFileSync('sqlite3',[oldDb,"CREATE TABLE sessions (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, project_root TEXT NOT NULL, harness TEXT NOT NULL, allowed_tools TEXT NOT NULL, created_at REAL NOT NULL, provider_session_id TEXT, state TEXT NOT NULL, seq INTEGER NOT NULL, process_group INTEGER, process_start REAL); INSERT INTO sessions VALUES ('old-session','JOB-0','"+project+"','claude-code','[]',1,'old-provider','idle',0,NULL,NULL);"],{stdio:'pipe'});
  server=await startServer({AI_CONTROL_DB:oldDb,AI_PROFILES:JSON.stringify(listed)});
  const o=client();
  const old=ok(await o.request('session.list')).sessions.find(s=>s.sessionId==='old-session');
  assert.equal(old.profile,null);assert.equal(old.state,'detached');
  assert.equal((await startWith(o,{prompt:'upgraded',profile:'claude-work'})).profile,'claude-work');
  o.close();
  await stopServer(server);server=null;

  // Without a claude binary the harness is reported missing and refused.
  server=await startServer({AI_CLAUDE_BIN:join(root,'absent')});
  const c=client();
  assert.equal(ok(await c.request('health')).harnesses['claude-code'],'missing');
  failsWith(await c.request('session.start',base),'harness_unavailable');
  c.close();
  console.log('PASS control socket: private socket, health, managed claude-code turns, replay, process-group interrupt, restore and resume, SIGKILL escalation, close mid-turn, leftover harness killed at relaunch, profiles');
}finally{
  if(server)await stopServer(server);
  rmSync(root,{recursive:true,force:true});
}
