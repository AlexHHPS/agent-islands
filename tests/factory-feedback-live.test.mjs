import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,readdirSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {FakeControl,makeRepo,writeRegistry,startFactory,stopFactory,client,waitFor} from './factory-fake-control.mjs';

// A feedback session reaches the factory in rounds. By rounds, each is a job that starts from the one before;
// live, each note is a turn of one job's agent, which answers note by note until the owner ends the session.
const root=mkdtempSync(join(tmpdir(),'flive-')),home=join(root,'state'),repo=join(root,'repo'),sock=join(root,'c.sock'),feedbackRoot=join(root,'qa-feedback');
// What Agent Islands writes for one round: only that round's notes, numbered as in the session.
function round(id,number,notes){
 const dir=join(feedbackRoot,id);mkdirSync(dir,{recursive:true});
 const items=notes.map(([n,text])=>{const tag=String(n).padStart(2,'0'),crop='crop-'+tag+'.png',shot='shot-'+tag+'.jpg';writeFileSync(join(dir,crop),'crop '+tag);writeFileSync(join(dir,shot),'shot '+tag);return {n,text,crop,shot,rect:null,screen:{width:400,height:800},label:'Trips'}});
 writeFileSync(join(dir,'feedback.json'),JSON.stringify({schemaVersion:1,id,round:number,projectId:'factory-demo',platform:'web',target:'https://trips.example',summary:'',items}));
 return dir;
}
let fake,factory;
try{
 makeRepo(repo);writeRegistry(home,repo);mkdirSync(feedbackRoot,{recursive:true});
 process.env.FACTORY_FEEDBACK_ROOT=feedbackRoot;process.env.FACTORY_LIVE_IDLE_MS='2500';
 fake=await new FakeControl(sock,{hold:true}).listen();
 factory=await startFactory(home,sock);
 const api=client(readFileSync(join(home,'token'),'utf8').trim());
 await waitFor(async()=>(await api('GET','/v1/health')).body.daemon_connected,'control connection');
 const send=(dir,extra={})=>api('POST','/v1/feedback',{project_id:'factory-demo',dir,...extra});
 const progress=async id=>(await api('GET','/v1/feedback/'+id)).body;
 const job=async id=>(await api('GET','/v1/jobs/'+id)).body.job;
 const sessionOf=jobId=>[...fake.sessions.values()].find(s=>s.jobId===jobId);
 const write=(name,text)=>workspace=>writeFileSync(join(workspace,name),text);
 assert.equal((await api('GET','/v1/feedback/'+randomUUID())).status,404);
 assert.match((await send(round(randomUUID(),1,[[1,'x']]),{mode:'weekly'})).body.error.message,/rounds or live/);

 // By rounds: the second round is another job, and it starts from what the first one left.
 const a=randomUUID(),first=await send(round(a,1,[[1,'The save button should be green'],[2,'The list is cut off']]),{mode:'rounds'});
 assert.equal(first.status,201);assert.equal(first.body.round,1);
 const s1=await waitFor(()=>sessionOf(first.body.job.id),'the first round to start');
 assert.equal((await progress(a)).rounds[0].state,'working');
 fake.agent=write('green.css','button{color:green}\n');fake.complete(s1.sessionId);
 await waitFor(async()=>(await job(first.body.job.id)).state==='ready_for_review','the first round to finish');
 const second=await send(round(a,2,[[3,'Bigger title']]),{mode:'rounds'});
 assert.equal(second.status,201);assert.notEqual(second.body.job.id,first.body.job.id);assert.equal(second.body.round,2);
 const s2=await waitFor(()=>sessionOf(second.body.job.id),'the second round to start'),started=fake.requests.find(r=>r.op==='session.start'&&r.jobId===second.body.job.id);
 assert(started.prompt.includes('This is round 2 of the same feedback session')&&started.prompt.includes('3. .factory-input/crop-03.png')&&!started.prompt.includes('crop-01.png'),'the round carries its own notes');
 assert(existsSync(join(s2.projectRoot,'green.css')),'the second round starts from the first round\'s result');
 assert.deepEqual(readdirSync(join(s2.projectRoot,'.factory-input')).sort(),['.gitignore','crop-03.png','feedback.json','shot-03.jpg']);
 fake.agent=write('title.css','h1{font-size:2em}\n');fake.complete(s2.sessionId);
 await waitFor(async()=>(await job(second.body.job.id)).state==='ready_for_review','the second round to finish');
 assert.deepEqual((await progress(a)).rounds.map(r=>[r.round,r.notes,r.state,r.job.id,r.job.changed]),[[1,[1,2],'done',first.body.job.id,true],[2,[3],'done',second.body.job.id,true]]);
 const repeated=await send(round(a,2,[[3,'Bigger title']]),{mode:'rounds'});assert.equal(repeated.status,200);assert.equal(repeated.body.job.id,second.body.job.id,'a round is taken once');
 assert.equal((await api('GET','/v1/jobs')).body.jobs.length,2);
 // A round that did not end well is skipped: the next one starts from the last result that stands.
 const third=await send(round(a,3,[[4,'Wider margins']]),{mode:'rounds'}),s3=await waitFor(()=>sessionOf(third.body.job.id),'the third round to start');
 await api('POST','/v1/jobs/'+third.body.job.id+'/cancel');await waitFor(async()=>(await job(third.body.job.id)).state==='cancelled','the third round to be cancelled');
 const fourth=await send(round(a,4,[[5,'Wider margins, again']]),{mode:'rounds'}),s4=await waitFor(()=>sessionOf(fourth.body.job.id),'the fourth round to start');
 assert(s3.sessionId!==s4.sessionId&&existsSync(join(s4.projectRoot,'title.css'))&&existsSync(join(s4.projectRoot,'green.css')),'the work of the rounds that ended well is kept');
 fake.agent=write('margin.css','main{margin:2em}\n');fake.complete(s4.sessionId);
 await waitFor(async()=>(await job(fourth.body.job.id)).state==='ready_for_review','the fourth round to finish');

 // Live: one job. Each note is a turn of its agent, which answers it; the job waits between notes.
 const b=randomUUID(),live=await send(round(b,1,[[1,'The save button should be green']]),{mode:'live'});
 assert.equal(live.status,201);assert.equal(live.body.job.live,true);
 const session=await waitFor(()=>sessionOf(live.body.job.id),'the live session to start'),opening=fake.requests.find(r=>r.op==='session.start'&&r.jobId===live.body.job.id);
 assert(opening.prompt.includes('giving product feedback live')&&opening.prompt.includes('1. .factory-input/crop-01.png')&&!opening.prompt.includes('REPORT.md'),'the first note opens the session and no report is asked yet');
 await waitFor(async()=>(await progress(b)).rounds[0].state==='working','the first note to be worked on');
 // A note that arrives while the agent is busy waits for its turn.
 const queued=await send(round(b,2,[[2,'The list is cut off']]),{mode:'live'});
 assert.equal(queued.status,201);assert.equal(queued.body.job.id,live.body.job.id,'a live session is one job');
 assert.deepEqual((await progress(b)).rounds.map(r=>r.state),['working','queued']);
 assert.equal((await send(round(b,3,[[3,'x']]),{mode:'rounds'})).status,409,'a live session does not turn into rounds');
 const sends=()=>fake.requests.filter(r=>r.op==='session.send'&&r.sessionId===session.sessionId);
 fake.agent=write('green.css','button{color:green}\n');fake.complete(session.sessionId,{status:'completed',exitCode:0,text:'The save button is green now.'});
 const turn=await waitFor(()=>sends()[0],'the second note to reach the agent');
 assert(turn.prompt.includes('Another note from the owner')&&turn.prompt.includes('2. .factory-input/crop-02.png'));
 assert.deepEqual(readdirSync(join(session.projectRoot,'.factory-input')).sort(),['.gitignore','crop-01.png','crop-02.png','feedback.json','shot-01.jpg','shot-02.jpg'],'the images of every note stay at hand');
 assert.deepEqual((await progress(b)).rounds.map(r=>[r.state,r.reply]),[['done','The save button is green now.'],['working',null]]);
 fake.agent=write('list.css','ul{overflow:auto}\n');fake.complete(session.sessionId,{status:'completed',exitCode:0,text:'The list scrolls.'});
 await waitFor(async()=>(await progress(b)).rounds[1].state==='done','the second note to be answered');
 assert.equal((await job(live.body.job.id)).state,'implementing','the job waits for more notes');
 // The owner ends the session: the agent is asked for its report and the job goes through its checks.
 assert.equal((await api('POST','/v1/feedback/'+b+'/finish')).status,200);
 const closing=await waitFor(()=>sends()[1],'the closing turn');
 assert(closing.prompt.includes('ended the feedback session')&&closing.prompt.includes('.factory-report/REPORT.md'));
 // A note written after the end is not lost: it opens the next job of the session, which waits for this one.
 const late=await send(round(b,3,[[3,'One more thing']]),{mode:'live'});assert.equal(late.status,201);assert.notEqual(late.body.job.id,live.body.job.id);
 fake.agent=()=>{};fake.complete(session.sessionId,{status:'completed',exitCode:0,text:'Both notes are done.'});
 const done=await waitFor(async()=>{const j=await job(live.body.job.id);return j.state==='ready_for_review'&&j},'the live job to finish');
 assert.equal(done.changed,true);assert(!existsSync(join(session.projectRoot,'.factory-input')));
 const patch=(await api('GET','/v1/jobs/'+done.id+'/artifacts?path=diff.patch')).body.toString('utf8');assert(patch.includes('green.css')&&patch.includes('list.css')&&!patch.includes('factory-input'));
 assert.equal((await api('GET','/v1/jobs/'+done.id+'/artifacts?path=summary.md')).body.toString('utf8').trim(),'Both notes are done.');
 const again=await waitFor(()=>sessionOf(late.body.job.id),'the next job of the session to start');
 assert(existsSync(join(again.projectRoot,'list.css')),'it continues from the result of the session that ended');
 fake.agent=()=>{};fake.complete(again.sessionId,{status:'completed',exitCode:0,text:'Noted.'});
 await waitFor(async()=>(await progress(b)).rounds[2].state==='done','the late note to be answered');
 await api('POST','/v1/jobs/'+late.body.job.id+'/cancel');await waitFor(async()=>(await job(late.body.job.id)).state==='cancelled','the late job to be cancelled');
 await waitFor(()=>readdirSync(join(home,'inputs')).length===0,'the staged copies to be removed');

 // A live session left alone is closed by the factory, so it does not hold the queue.
 const c=randomUUID(),idle=await send(round(c,1,[[1,'Darker header']]),{mode:'live'});
 const left=await waitFor(()=>sessionOf(idle.body.job.id),'the idle session to start');
 fake.agent=write('header.css','header{background:#111}\n');fake.complete(left.sessionId,{status:'completed',exitCode:0,text:'Darker.'});
 const auto=await waitFor(()=>fake.requests.find(r=>r.op==='session.send'&&r.sessionId===left.sessionId),'the factory to close the idle session',8000);
 assert(auto.prompt.includes('ended the feedback session'));
 fake.agent=()=>{};fake.complete(left.sessionId);
 await waitFor(async()=>(await job(idle.body.job.id)).state==='ready_for_review','the idle job to finish');
 // A cancelled live session stops waiting.
 const d=randomUUID(),stopped=await send(round(d,1,[[1,'x']]),{mode:'live'});
 const waiting=await waitFor(()=>sessionOf(stopped.body.job.id),'the session to start');fake.complete(waiting.sessionId);
 await waitFor(async()=>(await progress(d)).rounds[0].state==='done','the note to be answered');
 await api('POST','/v1/jobs/'+stopped.body.job.id+'/cancel');
 await waitFor(async()=>(await job(stopped.body.job.id)).state==='cancelled','the waiting job to be cancelled');
 console.log('PASS factory feedback rounds and live: a round per job that starts from the last, one live job with a turn per note, replies per note, queued notes, closing report, a note after the end, a round after a cancelled one, idle close and cancel');
}finally{if(factory)await stopFactory(factory);if(fake)await fake.close();rmSync(root,{recursive:true,force:true})}
