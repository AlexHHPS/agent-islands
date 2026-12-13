import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,statSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {request} from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {FakeControl,PORT,makeRepo,writeRegistry,startFactory,stopFactory,client,jobBody,waitFor} from './factory-fake-control.mjs';

const root=mkdtempSync(join(tmpdir(),'fapi-')),home=join(root,'state'),repo=join(root,'repo'),sock=join(root,'c.sock');
const rawGet=(path,token)=>new Promise((resolve,reject)=>request({host:'127.0.0.1',port:PORT,path,headers:{authorization:`Bearer ${token}`}},res=>{res.resume();resolve(res.statusCode)}).on('error',reject).end());
let factory,fake;
try{
 makeRepo(repo);writeRegistry(home,repo);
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
 assert.deepEqual(health.harnesses,{'claude-code':'missing',codex:'missing',pi:'missing'});
 assert.match(health.version,/^\d+\.\d+\.\d+/);
 const offline=await api('POST','/v1/jobs',jobBody());
 assert.equal(offline.status,400,'no job while the app is closed');assert.match(offline.body.error.message,/not available/);

 fake=await new FakeControl(sock,{hold:true}).listen();
 health=await waitFor(async()=>{const h=(await api('GET','/v1/health')).body;return h.daemon_connected&&h.version==='9.9.9-fake'&&h},'reconnect to the control socket and its health');
 assert.equal(health.version,'9.9.9-fake');assert.equal(health.harnesses.codex,'available');assert.equal(health.harnesses.pi,'missing');
 assert.deepEqual((await api('GET','/v1/projects')).body,{projects:[{id:'factory-demo',name:'Factory demo',harnesses:['claude-code','codex','pi']}]});

 assert.equal((await api('POST','/v1/jobs',jobBody({project_id:'nope'}))).status,400,'unknown project');
 assert.equal((await api('POST','/v1/jobs',jobBody({execution:{implementer:'pi'}}))).status,400,'harness missing in the app');
 const malformed=await fetch(`http://127.0.0.1:${PORT}/v1/jobs`,{method:'POST',headers:{authorization:`Bearer ${token}`},body:'{'});
 assert.equal(malformed.status,400);assert.equal((await malformed.json()).error.code,'invalid_json');

 const body=jobBody();
 const first=await api('POST','/v1/jobs',body),second=await api('POST','/v1/jobs',body);
 assert.equal(first.status,201);assert.equal(second.status,200);
 assert.equal(first.body.job.id,second.body.job.id);assert.match(first.body.job.id,/^JOB-\d+$/);
 assert.equal(new DatabaseSync(join(home,'factory.sqlite'),{readOnly:true}).prepare('SELECT COUNT(*) AS n FROM jobs').get().n,1,'idempotent POST stores one row');
 const id=first.body.job.id;
 await waitFor(async()=>(await api('GET',`/v1/jobs/${id}`)).body.job.state==='implementing','implementing');
 assert.equal(fake.count('session.start'),1);
 const start=fake.requests.find(r=>r.op==='session.start');
 assert.equal(start.harness,'claude-code');assert.equal(start.jobId,id);assert.deepEqual(start.allowedTools,['Read','Edit','Write','Bash(node --test*)']);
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
 assert.deepEqual((await api('GET','/v1/jobs')).body.jobs.map(j=>j.id),[id]);
 writeRegistry(home,repo,{id:'second',name:'Second'});
 assert.equal((await api('POST','/v1/jobs',jobBody({project_id:'second'}))).status,201,'projects registered after start accept jobs');
 const asGuest=()=>jobBody({project_id:'second',source:{channel:'ingress',source_message_id:crypto.randomUUID(),principal:'instinct'}});
 assert.equal((await api('POST','/v1/jobs',asGuest())).status,400,'a principal outside the registry is refused');
 const registry=JSON.parse(readFileSync(join(home,'projects.json'),'utf8'));
 writeFileSync(join(home,'projects.json'),JSON.stringify({...registry,principals:['instinct']}));
 assert.equal((await api('POST','/v1/jobs',asGuest())).status,201,'a registered client principal creates jobs');
 writeFileSync(join(home,'projects.json'),JSON.stringify(registry));
 assert.equal((await api('POST','/v1/jobs',asGuest())).status,400,'removing the principal revokes it at once');
 console.log('PASS factory API: bearer auth, file modes, reconnect health, validation, idempotent jobs, events pagination and path traversal');
}finally{
 if(factory)await stopFactory(factory);
 if(fake)await fake.close();
 rmSync(root,{recursive:true,force:true});
}
