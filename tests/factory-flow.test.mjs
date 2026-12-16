import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {FakeControl,makeRepo,writeRegistry,startFactory,stopFactory,client,jobBody,waitFor,writeFailingTest} from './factory-fake-control.mjs';

const root=mkdtempSync(join(tmpdir(),'fflow-')),home=join(root,'state'),repo=join(root,'repo'),sock=join(root,'c.sock');
const git=(cwd,...args)=>execFileSync('git',args,{cwd,stdio:'pipe'}).toString().trim();
let factory,fake;
try{
 const base=makeRepo(repo);writeRegistry(home,repo);
 fake=await new FakeControl(sock,{hold:true}).listen();
 factory=await startFactory(home,sock);
 const api=client(readFileSync(join(home,'token'),'utf8').trim());
 await waitFor(async()=>(await api('GET','/v1/health')).body.daemon_connected,'control connection');
 const state=async id=>(await api('GET',`/v1/jobs/${id}`)).body.job;
 const until=(id,wanted)=>waitFor(async()=>{const job=await state(id);return job.state===wanted&&job},`${id} ${wanted}`);
 const sessionOf=id=>[...fake.sessions.values()].find(s=>s.jobId===id);

 // Happy path with MAX_ACTIVE_JOBS=1: the second job waits in queued until the first finishes.
 const a=(await api('POST','/v1/jobs',jobBody())).body.job,b=(await api('POST','/v1/jobs',jobBody({execution:{implementer:'codex'}}))).body.job;
 await until(a.id,'implementing');
 await new Promise(r=>setTimeout(r,1500));
 assert.equal((await state(b.id)).state,'queued','one active job at a time');
 assert.equal(fake.count('session.start'),1);
 assert(!('profile' in fake.requests.find(r=>r.op==='session.start')),'a job without a profile starts its session as before');
 assert.equal(a.profile,null);
 fake.complete(sessionOf(a.id).sessionId);
 const done=await until(a.id,'ready_for_review');
 const worktree=join(home,'workspaces',a.id,'attempt-001');
 assert.equal(done.result_sha,git(repo,'rev-parse',`job/${a.id}`),'result_sha is the job branch head');
 assert.notEqual(done.result_sha,base);
 assert.equal(done.changed,true);assert.equal(done.review,null);
 assert.equal(git(worktree,'log','-1','--format=%an'),'Agent Islands Factory');
 assert.equal(git(repo,'rev-parse','main'),base,'the project default branch is untouched');
 const dir=join(home,'artifacts',a.id,'attempt-001'),manifest=JSON.parse(readFileSync(join(dir,'manifest.json'),'utf8'));
 assert.equal(manifest.result_sha,done.result_sha);assert.equal(manifest.exit_code,0);
 assert.deepEqual(manifest.artifacts.map(x=>x.path),['checks/test.log','diff.patch','summary.md']);
 assert.equal(readFileSync(join(dir,'summary.md'),'utf8'),'Done.\n',"the agent's last reply is kept as the job's summary");
 assert.match(fake.requests.find(r=>r.op==='session.start').prompt,/^Add sum\(a,b\) in sum\.js with a node:test test\.\n\nWhen you finish, write a short report for the product owner in \.factory-report\/REPORT\.md/);
 for(const x of manifest.artifacts)assert.equal(createHash('sha256').update(readFileSync(join(dir,x.path))).digest('hex'),x.sha256,x.path);
 assert.match(readFileSync(join(dir,'checks/test.log'),'utf8'),/pass 1\n[^]*\[exit 0\]/);
 const listed=(await api('GET',`/v1/jobs/${a.id}/artifacts`)).body.artifacts;
 assert.deepEqual(listed.map(x=>x.path).sort(),['checks/test.log','diff.patch','manifest.json','summary.md']);
 const log=await api('GET',`/v1/jobs/${a.id}/artifacts?path=checks/test.log`);
 assert.equal(createHash('sha256').update(log.body).digest('hex'),listed[0].sha256);
 const types=(await api('GET',`/v1/jobs/${a.id}/events`)).body.events.filter(e=>e.type==='state').map(e=>e.data.to);
 assert.deepEqual(types,['preparing','implementing','validating','ready_for_review']);

 let notes=(await api('GET','/v1/notifications')).body.notifications;
 assert.equal(notes.length,1);assert.equal(notes[0].job_id,a.id);assert.equal(notes[0].state,'ready_for_review');assert.equal(notes[0].artifact_count,4);assert.equal(notes[0].channel,'local');
 const claude=(await api('GET','/v1/capacity')).body.usage.find(u=>u.harness==='claude-code');
 assert.equal(claude.left_percent,50,'the tightest window leads');assert.deepEqual(claude.windows.map(w=>[w.window,w.left_percent]),[['5h',75],['week',50]]);
 assert.equal(claude.resets_at,'2100-01-01T00:00:00.000Z');assert.ok(Date.parse(claude.as_of)>0);
 assert.deepEqual((await api('POST',`/v1/notifications/${notes[0].id}/ack`)).body,{ok:true});
 assert.deepEqual((await api('GET','/v1/notifications')).body.notifications,[],'an acked notification is not delivered again');

 // The queued codex job starts once the lease is free; its tests fail, so it ends failed with an outbox row.
 await until(b.id,'implementing');
 assert.equal(sessionOf(b.id).harness,'codex');
 fake.agent=writeFailingTest;fake.complete(sessionOf(b.id).sessionId);
 const failed=await until(b.id,'failed');
 assert.equal(failed.reason,'The project tests failed.');
 notes=(await api('GET',`/v1/notifications?after=${notes[0].id}`)).body.notifications;
 assert.deepEqual(notes.map(n=>[n.job_id,n.state]),[[b.id,'failed']]);

 // Cancel with a confirmed interrupt: harness stopped, then cancelled, and the lease is released.
 const c=(await api('POST','/v1/jobs',jobBody())).body.job;
 await until(c.id,'implementing');
 const cancelled=await api('POST',`/v1/jobs/${c.id}/cancel`);
 assert.equal(cancelled.body.job.state,'cancelled');
 assert.equal(sessionOf(c.id).state,'interrupted','the harness received session.interrupt');
 assert.equal((await api('POST',`/v1/jobs/${c.id}/cancel`)).status,409);

 // Cancel without confirmation: cancel_pending, still implementing; when the session ends it becomes cancelled, not validated.
 fake.interrupt='refuse';
 const d=(await api('POST','/v1/jobs',jobBody())).body.job;
 await until(d.id,'implementing');
 assert.equal((await api('POST',`/v1/jobs/${d.id}/cancel`)).body.job.state,'implementing');
 const events=(await api('GET',`/v1/jobs/${d.id}/events`)).body.events;
 assert(events.some(e=>e.type==='cancel_pending'),'unconfirmed interrupt is recorded as cancel_pending');
 fake.complete(sessionOf(d.id).sessionId);
 assert.equal((await until(d.id,'cancelled')).result_sha,null);

 // Cancel during validating stops the recipe process.
 fake.interrupt='confirm';
 fake.agent=dir=>writeFileSync(join(dir,'slow.test.js'),"import test from 'node:test';\ntest('slow',()=>new Promise(r=>setTimeout(r,30000)));\n");
 const v=(await api('POST','/v1/jobs',jobBody())).body.job;
 await until(v.id,'implementing');fake.complete(sessionOf(v.id).sessionId);
 await until(v.id,'validating');
 const started=Date.now();
 assert.equal((await api('POST',`/v1/jobs/${v.id}/cancel`)).body.job.state,'cancelled');
 assert(Date.now()-started<10000,'the running recipe is stopped, not awaited');

 // A job that changes nothing (a check, a diagnosis) is a result when the agent reports; one that says nothing fails.
 fake.agent=()=>{};
 const check=(await api('POST','/v1/jobs',jobBody())).body.job;
 await until(check.id,'implementing');fake.complete(sessionOf(check.id).sessionId,{status:'completed',exitCode:0,text:'All 12 checks pass.'});
 const checked=await until(check.id,'ready_for_review');
 assert.equal(checked.changed,false);
 const noted=(await api('POST',`/v1/jobs/${check.id}/dismiss`)).body;assert.deepEqual([noted.merged,noted.job.review,noted.job.state],[false,'dismissed','ready_for_review']);
 assert.equal(checked.result_sha,base,'nothing was committed');assert.match(checked.reason,/^No changes/);
 assert.equal((await api('GET',`/v1/jobs/${check.id}/artifacts?path=summary.md`)).body.toString().trim(),'All 12 checks pass.');
 assert.equal(JSON.parse((await api('GET',`/v1/jobs/${check.id}/artifacts?path=manifest.json`)).body).changed,false);
 const silent=(await api('POST','/v1/jobs',jobBody())).body.job;
 await until(silent.id,'implementing');fake.complete(sessionOf(silent.id).sessionId,{status:'completed',exitCode:0,text:' '});
 assert.match((await until(silent.id,'failed')).reason,/without changing the project or reporting anything/);

 // A queued job is cancelled immediately; nothing is started for it.
 const e=(await api('POST','/v1/jobs',jobBody())).body.job,f=(await api('POST','/v1/jobs',jobBody())).body.job;
 await until(e.id,'implementing');
 assert.equal((await api('POST',`/v1/jobs/${f.id}/cancel`)).body.job.state,'cancelled');
 await api('POST',`/v1/jobs/${e.id}/cancel`);
 await new Promise(r=>setTimeout(r,1200));
 assert.equal(sessionOf(f.id),undefined);
 assert.deepEqual((await api('GET','/v1/notifications?after=0')).body.notifications.map(n=>n.state),['failed','ready_for_review','failed'],'cancel does not notify');
 // The owner's decision: accepting merges the result into the project here, once; uncommitted work in the project stops it.
 assert.equal((await api('POST',`/v1/jobs/${silent.id}/accept`)).status,409,'only a job that is ready for review can be accepted');
 writeFileSync(join(repo,'package.json'),'{}\n');
 const dirty=await api('POST',`/v1/jobs/${a.id}/accept`);
 assert.equal(dirty.status,409);assert.equal(dirty.body.error.code,'not_merged');assert.equal(git(repo,'rev-parse','main'),base,'a refused merge leaves the project alone');
 git(repo,'checkout','-q','--','package.json');
 const accepted=await api('POST',`/v1/jobs/${a.id}/accept`);
 assert.equal(accepted.status,200);assert.deepEqual([accepted.body.merged,accepted.body.branch,accepted.body.job.review],[true,'main','accepted']);
 assert.equal(git(repo,'rev-parse','main'),done.result_sha,'the project branch now holds the result');
 assert.equal((await api('POST',`/v1/jobs/${a.id}/dismiss`)).body.error.code,'already_reviewed');
 // The owner registers a repository as a project and forgets it; the repository itself is never touched.
 const second=join(root,'Second App');makeRepo(second);
 assert.equal((await api('POST','/v1/projects',{repo:join(root,'missing'),test:'node --test'})).body.error.code,'invalid_project');
 assert.equal((await api('POST','/v1/projects',{repo:root,test:'node --test'})).status,400,'a folder that is not a repository is refused');
 assert.equal((await api('POST','/v1/projects',{repo:second,test:' '})).status,400,'a test command is required');
 const added=await api('POST','/v1/projects',{repo:second,test:'node --test'});
 assert.equal(added.status,201);assert.deepEqual([added.body.project.id,added.body.project.name,'repo' in added.body.project],['second-app','Second App',false]);
 assert.equal((await api('POST','/v1/projects',{repo:second,test:'node --test'})).status,400,'the same folder is not registered twice');
 assert.deepEqual((await api('GET','/v1/projects')).body.projects.map(p=>p.id),['factory-demo','second-app']);
 const onSecond=await api('POST','/v1/jobs',jobBody({project_id:'second-app'}));assert.equal(onSecond.status,201,'a job can be created on the new project');
 assert.equal((await api('DELETE','/v1/projects/second-app')).body.error.code,'project_busy');
 await api('POST',`/v1/jobs/${onSecond.body.job.id}/cancel`);await until(onSecond.body.job.id,'cancelled');
 assert.equal((await api('DELETE','/v1/projects/second-app')).status,200);assert.equal((await api('DELETE','/v1/projects/second-app')).status,404);
 assert.deepEqual((await api('GET','/v1/projects')).body.projects.map(p=>p.id),['factory-demo']);assert.equal(git(second,'status','--porcelain'),'');
 console.log('PASS factory flow: queued to ready_for_review, single active lease, manifest sha256, outbox and ack, failed tests, confirmed, pending and validating cancel, project added and removed');
}finally{
 if(factory)await stopFactory(factory);
 if(fake)await fake.close();
 rmSync(root,{recursive:true,force:true});
}
