import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {FakeControl,makeRepo,writeRegistry,startFactory,stopFactory,client,jobBody,waitFor} from './factory-fake-control.mjs';

const root=mkdtempSync(join(tmpdir(),'frst-')),home=join(root,'state'),repo=join(root,'repo'),sock=join(root,'c.sock');
const count=(sql,...args)=>{const db=new DatabaseSync(join(home,'factory.sqlite'),{readOnly:true});try{return db.prepare(sql).get(...args).n}finally{db.close()}};
let factory,fake;
try{
 makeRepo(repo);writeRegistry(home,repo);
 fake=await new FakeControl(sock,{hold:true}).listen();
 factory=await startFactory(home,sock);
 const api=client(readFileSync(join(home,'token'),'utf8').trim());
 const connected=()=>waitFor(async()=>(await api('GET','/v1/health')).body.daemon_connected,'control connection');
 const state=async id=>(await api('GET',`/v1/jobs/${id}`)).body.job;
 const until=(id,wanted)=>waitFor(async()=>{const job=await state(id);return job.state===wanted&&job},`${id} ${wanted}`);
 const sessionOf=id=>[...fake.sessions.values()].find(s=>s.jobId===id);
 const restart=async()=>{await stopFactory(factory,'SIGKILL');factory=await startFactory(home,sock)};
 await connected();

 // Killed in implementing with the session alive: same job, same attempt, same session, then it finishes.
 const body=jobBody(),a=(await api('POST','/v1/jobs',body)).body.job;
 await until(a.id,'implementing');
 await restart();
 assert.equal((await api('POST','/v1/jobs',body)).body.job.id,a.id,'a replayed request after restart returns the same job');
 await until(a.id,'implementing');await connected();
 await waitFor(async()=>(await api('GET',`/v1/jobs/${a.id}/events`)).body.events.some(e=>e.type==='reconciled'),'reconciled event');
 fake.complete(sessionOf(a.id).sessionId);
 await until(a.id,'ready_for_review');
 assert.equal(count('SELECT COUNT(*) AS n FROM jobs'),1,'no duplicate job');
 assert.equal(count('SELECT COUNT(*) AS n FROM attempts'),1,'no duplicate attempt');
 assert.equal(fake.count('session.start'),1,'no second harness session');
 const events=(await api('GET',`/v1/jobs/${a.id}/events`)).body.events;
 assert.equal(events.filter(e=>e.type==='session.result').length,1,'session events are not duplicated by the replay');

 // Killed while the app is also closed: the attempt waits in implementing, then resumes when the socket returns.
 const b=(await api('POST','/v1/jobs',jobBody())).body.job;
 await until(b.id,'implementing');
 await stopFactory(factory,'SIGKILL');await fake.close();
 factory=await startFactory(home,sock);
 await new Promise(r=>setTimeout(r,1000));
 assert.equal((await state(b.id)).state,'implementing','no verdict while the app is unreachable');
 assert.equal((await api('GET','/v1/health')).body.daemon_connected,false);
 await fake.listen();await connected();
 fake.complete(sessionOf(b.id).sessionId);
 await until(b.id,'ready_for_review');

 // Killed while the app lost the session: ambiguous, so blocked with a reason and a notification; the next job proceeds.
 const c=(await api('POST','/v1/jobs',jobBody())).body.job;
 await until(c.id,'implementing');
 const d=(await api('POST','/v1/jobs',jobBody())).body.job;
 await stopFactory(factory,'SIGKILL');fake.forget();
 factory=await startFactory(home,sock);
 const blocked=await until(c.id,'blocked');
 assert.match(blocked.reason,/no longer known/);
 assert.equal(count("SELECT COUNT(*) AS n FROM notification_outbox WHERE state='blocked'"),1);
 await until(d.id,'implementing');
 assert.equal((await api('POST',`/v1/jobs/${c.id}/cancel`)).body.job.state,'cancelled','a blocked job without a live session can be cancelled');
 // The app quit mid-turn (sessions reopen detached, no result): the turn is lost, so blocked rather than guessed.
 fake.complete(sessionOf(d.id).sessionId);await until(d.id,'ready_for_review');
 const e=(await api('POST','/v1/jobs',jobBody())).body.job;
 await until(e.id,'implementing');
 await stopFactory(factory,'SIGKILL');fake.detachAll();
 factory=await startFactory(home,sock);
 assert.match((await until(e.id,'blocked')).reason,/stopped before finishing/);

 // The turn finished while factory-control was down and the app then restarted: the replayed result completes the job.
 const f=(await api('POST','/v1/jobs',jobBody())).body.job;
 await until(f.id,'implementing');
 await stopFactory(factory,'SIGKILL');fake.complete(sessionOf(f.id).sessionId);fake.detachAll();
 factory=await startFactory(home,sock);
 await until(f.id,'ready_for_review');
 assert.equal(count('SELECT COUNT(*) AS n FROM attempts'),6);
 assert.equal(fake.count('session.start'),6,'one session per job across every restart');
 console.log('PASS factory restart: reconciliation keeps one job, attempt and session; waits for the app; sessions lost or stopped mid-turn become blocked');
}finally{
 if(factory)await stopFactory(factory);
 if(fake?.server.listening)await fake.close();
 rmSync(root,{recursive:true,force:true});
}
