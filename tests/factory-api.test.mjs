import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,statSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {request} from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {MIGRATIONS} from '../factory/server/db.mjs';
import {FakeControl,PORT,makeRepo,writeRegistry,startFactory,stopFactory,client,jobBody,waitFor} from './factory-fake-control.mjs';

const root=mkdtempSync(join(tmpdir(),'fapi-')),home=join(root,'state'),repo=join(root,'repo'),sock=join(root,'c.sock');
const rawGet=(path,token)=>new Promise((resolve,reject)=>request({host:'127.0.0.1',port:PORT,path,headers:{authorization:`Bearer ${token}`}},res=>{res.resume();resolve(res.statusCode)}).on('error',reject).end());
let factory,fake;
try{
 makeRepo(repo);writeRegistry(home,repo,{profile:'claude-work'});
 // A database from before job profiles gains the column at start.
 const before=new DatabaseSync(join(home,'factory.sqlite'));before.exec(MIGRATIONS[0]);before.exec('PRAGMA user_version=1');before.close();
 const profiles=[{id:'claude-work',name:'Work',harness:'claude-code'},{id:'claude-personal',name:'Personal',harness:'claude-code'},{id:'codex-work',name:'Codex work',harness:'codex'}];
 factory=await startFactory(home,sock);
 const token=readFileSync(join(home,'token'),'utf8').trim(),api=client(token);
 assert.equal(statSync(join(home,'token')).mode&0o777,0o600);
 assert.equal(statSync(home).mode&0o777,0o700);
 assert.equal(statSync(join(home,'factory.sqlite')).mode&0o777,0o600);

 assert.equal((await client()('GET','/v1/health')).status,401,'no token');
 assert.equal((await client('wrong-token')('GET','/v1/jobs')).status,401,'wrong token');
 assert.equal((await client(token+'x')('POST','/v1/jobs',jobBody())).status,401,'token prefix');

 let health=(await api('GET','/v1/health')).body;
 assert.equal(health.daemon_connected,false);
 assert.deepEqual(health.harnesses,{'claude-code':'missing',codex:'missing',pi:'missing',vibe:'missing',hermes:'missing',perplexity:'missing'});
 assert.match(health.version,/^\d+\.\d+\.\d+/);assert.deepEqual(health.profiles,[]);
 const offline=await api('POST','/v1/jobs',jobBody());
 assert.equal(offline.status,400,'no job while the app is closed');assert.match(offline.body.error.message,/not available/);

 fake=await new FakeControl(sock,{hold:true,profiles}).listen();
 health=await waitFor(async()=>{const h=(await api('GET','/v1/health')).body;return h.daemon_connected&&h.version==='9.9.9-fake'&&h},'reconnect to the control socket and its health');
 assert.equal(health.version,'9.9.9-fake');assert.equal(health.harnesses.codex,'available');assert.equal(health.harnesses.pi,'missing');assert.equal(health.harnesses.vibe,'available');assert.equal(health.harnesses.hermes,'available');
 assert.deepEqual(health.profiles,profiles);
 assert.deepEqual((await api('GET','/v1/projects')).body,{projects:[{id:'factory-demo',name:'Factory demo',harnesses:['claude-code','codex','pi','vibe','hermes'],implementer:'claude-code',profile:'claude-work',allowed_profiles:null}]});
 const capacity=(await api('GET','/v1/capacity')).body;
 assert.deepEqual(capacity.harnesses,health.harnesses);assert.deepEqual(capacity.jobs,{active:0,queued:0});
 assert.deepEqual(capacity.usage.map(u=>[u.harness,u.profile]),[['codex','codex-work']]);assert('left_percent' in capacity.usage[0]);
 const withProfile=profile=>api('POST','/v1/jobs',jobBody({execution:{implementer:'claude-code',profile}}));
 for(const [profile,message] of [['claude-nope',/claude-nope profile is not available for claude-code/],['codex-work',/codex-work profile is not available for claude-code/],['Not A Profile',/execution\.profile must be/],[7,/execution\.profile must be/]]){
  const refused=await withProfile(profile);
  assert.equal(refused.status,400,String(profile));assert.match(refused.body.error.message,message);
 }
 assert.equal((await api('POST','/v1/jobs',jobBody({project_id:'nope'}))).status,400,'unknown project');
 assert.equal((await api('POST','/v1/jobs',jobBody({execution:{implementer:'pi'}}))).status,400,'harness missing in the app');
 const malformed=await fetch(`http://127.0.0.1:${PORT}/v1/jobs`,{method:'POST',headers:{authorization:`Bearer ${token}`},body:'{'});
 assert.equal(malformed.status,400);assert.equal((await malformed.json()).error.code,'invalid_json');

 const body=jobBody();
 const first=await api('POST','/v1/jobs',body),second=await api('POST','/v1/jobs',body);
 assert.equal(first.status,201);assert.equal(second.status,200);
 assert.equal(first.body.job.id,second.body.job.id);assert.match(first.body.job.id,/^JOB-\d+$/);
 assert.equal(first.body.job.profile,'claude-work','the project default profile applies');
 assert.equal(new DatabaseSync(join(home,'factory.sqlite'),{readOnly:true}).prepare('SELECT COUNT(*) AS n FROM jobs').get().n,1,'idempotent POST stores one row');
 const id=first.body.job.id;
 const chosen=await withProfile('claude-personal');
 assert.equal(chosen.status,201);assert.equal(chosen.body.job.profile,'claude-personal');
 assert.equal((await api('GET',`/v1/jobs/${chosen.body.job.id}`)).body.job.profile,'claude-personal','the job view shows its profile');
 assert.equal((await api('POST','/v1/jobs',jobBody({execution:{implementer:'codex',profile:'codex-work'}}))).status,201,'a chosen profile replaces the project default');
 const otherHarness=await api('POST','/v1/jobs',jobBody({execution:{implementer:'codex'}}));
 assert.equal(otherHarness.status,201);assert.equal(otherHarness.body.job.profile,null,'a default for another harness does not apply');
 // vibe and hermes have no profiles: the project default is another harness's and does not apply, and naming one is refused.
 for(const implementer of ['vibe','hermes']){
  const plainJob=await api('POST','/v1/jobs',jobBody({execution:{implementer}}));
  assert.equal(plainJob.status,201,implementer);assert.equal(plainJob.body.job.implementer,implementer);assert.equal(plainJob.body.job.profile,null,implementer+' runs without a profile');
  const named=await api('POST','/v1/jobs',jobBody({execution:{implementer,profile:'claude-work'}}));
  assert.equal(named.status,400);assert.match(named.body.error.message,new RegExp('claude-work profile is not available for '+implementer));
 }
 await waitFor(async()=>(await api('GET',`/v1/jobs/${id}`)).body.job.state==='implementing','implementing');
 assert.equal(fake.count('session.start'),1);
 const start=fake.requests.find(r=>r.op==='session.start');
 assert.equal(start.harness,'claude-code');assert.equal(start.jobId,id);assert.equal(start.profile,'claude-work','the profile reaches session.start');assert.deepEqual(start.allowedTools,['Read','Edit','Write','Bash(node --test*)']);
 assert(start.projectRoot.startsWith(join(home,'workspaces',id)),'the session runs in the job worktree, never the registry repo');

 const all=await waitFor(async()=>{const e=(await api('GET',`/v1/jobs/${id}/events`)).body.events;return e.length>=4&&e},'the first four events');
 assert.deepEqual(all.map(e=>e.seq),all.map((_,i)=>i+1));
 assert.equal(all[0].type,'created');
 const page=(await api('GET',`/v1/jobs/${id}/events?after=2`)).body.events;
 assert.deepEqual(page.map(e=>e.seq),all.slice(2).map(e=>e.seq),'after= returns only later events');
 assert.equal((await api('GET',`/v1/jobs/${id}/events?after=-1`)).status,400);

 assert.equal((await api('GET',`/v1/jobs/${id}/artifacts?path=../token`)).status,400);
 assert.equal((await api('GET',`/v1/jobs/${id}/artifacts?path=${encodeURIComponent('/etc/passwd')}`)).status,400);
 assert.equal(await rawGet(`/v1/jobs/${id}/artifacts/../../token`,token),400);
 assert.equal(await rawGet(`/v1/jobs/${id}/%2e%2e/%2e%2e/token`,token),400);
 assert.deepEqual((await api('GET',`/v1/jobs/${id}/artifacts`)).body,{artifacts:[]});
 assert.equal((await api('GET','/v1/jobs/JOB-999')).status,404);
 assert.equal((await api('GET','/v1/jobs/1')).status,404);
 assert.equal((await api('DELETE','/v1/jobs')).status,405);
 assert.equal((await api('POST','/v1/notifications/999/ack')).status,404);
 assert((await api('GET','/v1/jobs')).body.jobs.some(j=>j.id===id&&j.profile==='claude-work'));
 writeRegistry(home,repo,{id:'second',name:'Second',profiles:['claude-personal']});
 const plain=await api('POST','/v1/jobs',jobBody({project_id:'second'}));
 assert.equal(plain.status,201,'projects registered after start accept jobs');assert.equal(plain.body.job.profile,null,'no default, no profile');
 const outside=await api('POST','/v1/jobs',jobBody({project_id:'second',execution:{implementer:'claude-code',profile:'claude-work'}}));
 assert.equal(outside.status,400);assert.match(outside.body.error.message,/does not allow the claude-work profile/);
 assert.equal((await api('POST','/v1/jobs',jobBody({project_id:'second',execution:{implementer:'claude-code',profile:'claude-personal'}}))).status,201,'a profile in the project list is accepted');
 assert.deepEqual((await api('GET','/v1/projects')).body.projects,[{id:'second',name:'Second',harnesses:['claude-code','codex','pi','vibe','hermes'],implementer:'claude-code',profile:null,allowed_profiles:['claude-personal']}]);
 writeRegistry(home,repo,{id:'second',name:'Second',implementer:'codex'});
 const own=await api('POST','/v1/jobs',jobBody({project_id:'second',execution:{}}));
 assert.equal(own.status,201);assert.equal(own.body.job.implementer,'codex','a job that names no implementer runs on the project\'s own');
 writeRegistry(home,repo,{id:'second',name:'Second',profile:'claude-work',harnessProfiles:{codex:'codex-work'}});
 const perHarness=await api('POST','/v1/jobs',jobBody({project_id:'second',execution:{implementer:'codex'}}));
 assert.equal(perHarness.status,201);assert.equal(perHarness.body.job.profile,'codex-work','a harness with its own default profile runs under it');
 assert.equal((await api('POST','/v1/jobs',jobBody({project_id:'second'}))).body.job.profile,'claude-work','the other harnesses keep the project default');
 writeRegistry(home,repo,{id:'second',name:'Second',harnessProfiles:{codex:'Not A Profile'}});
 assert.equal((await api('GET','/v1/projects')).status,500,'a malformed per-harness profile makes the registry invalid');
 writeRegistry(home,repo,{id:'second',name:'Second',profiles:'claude-personal'});
 assert.equal((await api('GET','/v1/projects')).status,500,'a malformed profile list makes the registry invalid');
 writeRegistry(home,repo,{id:'second',name:'Second'});
 const asGuest=()=>jobBody({project_id:'second',source:{channel:'ingress',source_message_id:crypto.randomUUID(),principal:'instinct'}});
 assert.equal((await api('POST','/v1/jobs',asGuest())).status,400,'a principal outside the registry is refused');
 const registry=JSON.parse(readFileSync(join(home,'projects.json'),'utf8'));
 writeFileSync(join(home,'projects.json'),JSON.stringify({...registry,principals:['instinct']}));
 assert.equal((await api('POST','/v1/jobs',asGuest())).status,201,'a registered client principal creates jobs');
 writeFileSync(join(home,'projects.json'),JSON.stringify(registry));
 assert.equal((await api('POST','/v1/jobs',asGuest())).status,400,'removing the principal revokes it at once');
 console.log('PASS factory API: bearer auth, file modes, reconnect health, validation, idempotent jobs, events pagination, path traversal and job profiles');
}finally{
 if(factory)await stopFactory(factory);
 if(fake)await fake.close();
 rmSync(root,{recursive:true,force:true});
}
