import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {runRecipe} from '../factory/server/artifacts.mjs';
import {FakeControl,makeRepo,writeRegistry,startFactory,stopFactory,client,jobBody,waitFor,sleep} from './factory-fake-control.mjs';

const root=mkdtempSync(join(tmpdir(),'frec-')),home=join(root,'state'),repo=join(root,'repo'),sock=join(root,'c.sock'),scratch=join(root,'scratch');
const query=(sql,...args)=>{const db=new DatabaseSync(join(home,'factory.sqlite'),{readOnly:true});try{return db.prepare(sql).get(...args)}finally{db.close()}};
let factory,fake,orphan;
try{
 // A recipe that ignores SIGTERM is killed after the grace period instead of holding validation forever.
 makeRepo(scratch);
 writeFileSync(join(scratch,'stubborn.js'),"process.on('SIGTERM',()=>{});console.log('ready');setInterval(()=>{},1000);\n");
 let started=Date.now();
 assert.notEqual(await runRecipe('node stubborn.js',scratch,join(scratch,'logs','stubborn.log'),{timeout:1000}),0);
 assert.match(readFileSync(join(scratch,'logs','stubborn.log'),'utf8'),/ready\n[^]*\[exit SIGKILL\]/);
 assert(Date.now()-started<8000,'a recipe ignoring SIGTERM is killed');
 // A helper that outlives the recipe and keeps its stdout open does not hang validation.
 writeFileSync(join(scratch,'leak.js'),"import {spawn} from 'node:child_process';import {writeFileSync} from 'node:fs';\nconst c=spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{detached:true,stdio:'inherit'});writeFileSync('orphan.pid',String(c.pid));c.unref();\n");
 writeFileSync(join(scratch,'package.json'),JSON.stringify({type:'module'}));
 started=Date.now();
 assert.equal(await runRecipe('node leak.js',scratch,join(scratch,'logs','leak.log'),{timeout:60000}),0);
 orphan=Number(readFileSync(join(scratch,'orphan.pid'),'utf8'));
 assert(Date.now()-started<8000,'validation stops waiting for a pipe held by a leftover helper');
 assert.match(readFileSync(join(scratch,'logs','leak.log'),'utf8'),/\[exit 0\]/);

 makeRepo(repo);writeRegistry(home,repo);
 fake=await new FakeControl(sock,{hold:true}).listen();
 factory=await startFactory(home,sock);
 const api=client(readFileSync(join(home,'token'),'utf8').trim());
 const connected=()=>waitFor(async()=>(await api('GET','/v1/health')).body.daemon_connected,'control connection');
 const state=async id=>(await api('GET',`/v1/jobs/${id}`)).body.job;
 const until=(id,wanted)=>waitFor(async()=>{const job=await state(id);return job.state===wanted&&job},`${id} ${wanted}`);
 const events=async id=>(await api('GET',`/v1/jobs/${id}/events`)).body.events.map(e=>e.type);
 const sessionOf=id=>[...fake.sessions.values()].find(s=>s.jobId===id&&s.projectRoot!==repo);
 await connected();

 // A finished job's session is closed in the app; a failed close leaves the job state unchanged.
 const a=(await api('POST','/v1/jobs',jobBody())).body.job;
 await until(a.id,'implementing');fake.complete(sessionOf(a.id).sessionId);
 await until(a.id,'ready_for_review');
 await waitFor(()=>sessionOf(a.id).closed,'session closed after ready_for_review');
 fake.closeFails=true;
 const b=(await api('POST','/v1/jobs',jobBody())).body.job;
 await until(b.id,'implementing');fake.complete(sessionOf(b.id).sessionId);
 await until(b.id,'ready_for_review');
 await waitFor(()=>fake.requests.some(r=>r.op==='session.close'&&r.sessionId===sessionOf(b.id).sessionId),'close attempted');
 await sleep(300);
 assert.equal((await state(b.id)).state,'ready_for_review','a failed session.close does not change the job');
 assert(!sessionOf(b.id).closed);
 fake.closeFails=false;

 // Cancel while a recipe ignores SIGTERM answers within a bounded time with cancel_pending, then ends cancelled.
 writeRegistry(home,repo,{recipes:{test:'node stubborn.js'}});
 fake.agent=dir=>writeFileSync(join(dir,'stubborn.js'),"process.on('SIGTERM',()=>{});console.log('ready');setInterval(()=>{},1000);\n");
 const v=(await api('POST','/v1/jobs',jobBody())).body.job;
 await until(v.id,'implementing');fake.complete(sessionOf(v.id).sessionId);
 await until(v.id,'validating');
 const recipeLog=join(home,'artifacts',v.id,'attempt-001','checks','test.log');
 await waitFor(()=>{try{return readFileSync(recipeLog,'utf8').includes('ready')}catch{return false}},'stubborn recipe ready');
 started=Date.now();
 const pending=(await api('POST',`/v1/jobs/${v.id}/cancel`)).body.job;
 assert(Date.now()-started<5000,'cancel does not wait for a stuck process');
 assert.equal(pending.state,'validating');
 assert((await events(v.id)).includes('cancel_pending'));
 await until(v.id,'cancelled');
 await waitFor(()=>sessionOf(v.id).closed,'session closed after cancelled');
 writeRegistry(home,repo);

 // After an app relaunch the session is detached: no confirmed interrupt, so the job is not cancelled on the spot.
 const d=(await api('POST','/v1/jobs',jobBody())).body.job;
 await until(d.id,'implementing');
 fake.detachAll();
 assert.equal((await api('POST',`/v1/jobs/${d.id}/cancel`)).body.job.state,'implementing');
 let types=await events(d.id);
 assert(types.includes('cancel_pending'));assert(!types.includes('interrupt_confirmed'),'a detached session is not reported as interrupted');
 await fake.close();await fake.listen();
 assert.match((await until(d.id,'blocked')).reason,/stopped before finishing/,'a detached session without a result becomes blocked, not cancelled');
 const interrupts=fake.count('session.interrupt');
 assert.equal((await api('POST',`/v1/jobs/${d.id}/cancel`)).body.job.state,'cancelled','the operator cancels the blocked job');
 assert.equal(fake.count('session.interrupt'),interrupts,'a blocked job is cancelled without another interrupt');
 assert(!(await events(d.id)).includes('interrupt_confirmed'));
 assert(sessionOf(d.id).closed,'the cancelled job closes its session');

 // Crash between session.start and saving its id: the restart adopts the session for this worktree, not another with the same job id.
 const next=`JOB-${query('SELECT MAX(id) AS n FROM jobs').n+1}`,decoy=randomUUID();
 fake.sessions.set(decoy,{sessionId:decoy,providerSessionId:randomUUID(),jobId:next,projectRoot:repo,state:'running',seq:0,events:[],subscribers:new Set()});
 fake.startDelay=2000;
 const starts=fake.count('session.start');
 const e=(await api('POST','/v1/jobs',jobBody())).body.job;
 assert.equal(e.id,next);
 await waitFor(()=>fake.count('session.start')>starts,'session.start sent');
 await stopFactory(factory,'SIGKILL');fake.startDelay=0;
 factory=await startFactory(home,sock);
 await waitFor(()=>query("SELECT s.session_id FROM sessions s JOIN attempts a ON a.id=s.attempt_id JOIN jobs j ON j.id=a.job_id WHERE j.id=?",Number(e.id.slice(4))),'adopted session saved');
 assert.equal(query("SELECT s.session_id AS id FROM sessions s JOIN attempts a ON a.id=s.attempt_id WHERE a.job_id=?",Number(e.id.slice(4))).id,sessionOf(e.id).sessionId,'the adopted session runs in the attempt worktree');
 assert.equal(fake.count('session.start'),starts+1,'no second session.start');
 fake.complete(sessionOf(e.id).sessionId);
 await until(e.id,'ready_for_review');
 console.log('PASS factory recovery: stuck recipes killed, bounded cancel, detached sessions not reported interrupted, sessions closed on finish, adoption by worktree');
}finally{
 if(orphan){try{process.kill(orphan,'SIGKILL')}catch(error){if(error.code!=='ESRCH')throw error}}
 if(factory)await stopFactory(factory);
 if(fake?.server.listening)await fake.close();
 rmSync(root,{recursive:true,force:true});
}
