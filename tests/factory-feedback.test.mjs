import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,readdirSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {FakeControl,makeRepo,writeRegistry,startFactory,stopFactory,client,waitFor,writeSum} from './factory-fake-control.mjs';

// A feedback session becomes a job: its notes are the prompt, its images are in the workspace while the agent works
// and never reach a commit; a session someone asked for answers to whoever asked.
const root=mkdtempSync(join(tmpdir(),'ffeed-')),home=join(root,'state'),repo=join(root,'repo'),sock=join(root,'c.sock'),feedbackRoot=join(root,'qa-feedback');
function feedbackFolder({notes=[{text:'The save button should be green'},{text:'The list is cut off at the bottom'}],platform='ios',drop}={}){
 const id=randomUUID(),dir=join(feedbackRoot,id);mkdirSync(dir,{recursive:true});
 const items=notes.map((note,index)=>{const tag=String(index+1).padStart(2,'0'),crop='crop-'+tag+'.png',shot='shot-'+tag+'.jpg';writeFileSync(join(dir,crop),'crop '+tag);writeFileSync(join(dir,shot),'shot '+tag);return {n:index+1,text:note.text,crop,shot,rect:{x:10,y:20,width:300,height:80},screen:{width:400,height:800},label:'com.example.trips'}});
 writeFileSync(join(dir,'feedback.json'),JSON.stringify({schemaVersion:1,id,projectId:'factory-demo',platform,target:'iPhone Test · com.example.trips',summary:'Almost there',items}));
 writeFileSync(join(dir,'FEEDBACK.md'),'# Feedback\n');
 if(drop)rmSync(join(dir,drop));
 return dir;
}
let fake,factory;
try{
 makeRepo(repo);writeRegistry(home,repo);mkdirSync(feedbackRoot,{recursive:true});
 writeFileSync(join(home,'projects.json'),JSON.stringify({...JSON.parse(readFileSync(join(home,'projects.json'),'utf8')),principals:['muse']}));
 process.env.FACTORY_FEEDBACK_ROOT=feedbackRoot;
 fake=await new FakeControl(sock,{hold:true}).listen();
 factory=await startFactory(home,sock);
 const api=client(readFileSync(join(home,'token'),'utf8').trim());
 await waitFor(async()=>(await api('GET','/v1/health')).body.daemon_connected,'control connection');
 const send=(dir,extra={})=>api('POST','/v1/feedback',{project_id:'factory-demo',dir,...extra});

 // Only a folder Agent Islands wrote is accepted, complete and for a known project.
 const outside=join(root,'elsewhere');mkdirSync(outside);
 for(const [body,expected] of [[{project_id:'factory-demo',dir:outside},/Agent Islands wrote/],[{project_id:'factory-demo',dir:join(feedbackRoot,'missing')},/does not exist/],[{project_id:'factory-demo',dir:feedbackFolder({drop:'crop-02.png'})},/missing crop-02.png/],[{project_id:'factory-demo',dir:feedbackFolder({notes:[]})},/between 1 and 60/],[{project_id:'nope',dir:feedbackFolder()},/not registered/]]){
  const refused=await api('POST','/v1/feedback',body);assert.equal(refused.status,400,JSON.stringify(refused.body));assert.match(refused.body.error.message,expected);
 }
 assert.equal((await api('GET','/v1/jobs')).body.jobs.length,0);assert.deepEqual(readdirSync(join(home,'inputs')),[],'a refused feedback leaves no files');

 // The owner's own session: one job, the notes in its prompt and the images in its workspace.
 const dir=feedbackFolder(),created=await send(dir);
 assert.equal(created.status,201);assert.equal(created.body.notes,2);assert.equal(created.body.job.title,'Feedback (ios): The save button should be green (+1)');
 const started=await waitFor(()=>fake.requests.find(r=>r.op==='session.start'),'the agent session'),input=join(started.projectRoot,'.factory-input');
 for(const expected of ['given while using the product (ios: iPhone Test · com.example.trips)','There are 2 notes','1. .factory-input/crop-01.png (screen .factory-input/shot-01.jpg, region x=10 y=20 300x80 of 400x800; com.example.trips)','   The save button should be green','2. .factory-input/crop-02.png','General comment from the owner: Almost there','.factory-report/REPORT.md'])assert(started.prompt.includes(expected),expected);
 assert.deepEqual(readdirSync(input).sort(),['.gitignore','FEEDBACK.md','crop-01.png','crop-02.png','feedback.json','shot-01.jpg','shot-02.jpg']);assert.equal(readFileSync(join(input,'crop-02.png'),'utf8'),'crop 02');
 rmSync(dir,{recursive:true});
 assert.equal((await send(dir)).status,400,'the session folder is gone');
 fake.agent=workspace=>{assert(existsSync(join(workspace,'.factory-input','crop-01.png')),'the agent can open the images');writeSum(workspace)};
 fake.complete([...fake.sessions.keys()][0]);
 const done=await waitFor(async()=>{const job=(await api('GET','/v1/jobs/'+created.body.job.id)).body.job;return job.state==='ready_for_review'&&job},'the job to finish');
 assert.equal(done.changed,true);assert(!existsSync(input),'the images leave the workspace');
 const patch=(await api('GET','/v1/jobs/'+done.id+'/artifacts?path=diff.patch')).body.toString('utf8');assert(patch.includes('sum.js')&&!patch.includes('factory-input'),'the images are never committed');
 await waitFor(()=>readdirSync(join(home,'inputs')).length===0,'the staged copy to be removed');

 // A session asked for by someone else: Agent Islands is told to open it, and the job answers to whoever asked.
 const source={channel:'a2a',source_message_id:'msg-1',principal:'muse'};
 for(const [body,expected] of [[{project_id:'nope',platform:'ios',source},/not registered/],[{project_id:'factory-demo',platform:'tv',source},/platform/],[{project_id:'factory-demo',platform:'web',source},/needs a url/],[{project_id:'factory-demo',platform:'web',url:'file:///etc/passwd',source},/address/],[{project_id:'factory-demo',platform:'ios',source:{...source,principal:'stranger'}},/principal/]]){
  const refused=await api('POST','/v1/feedback-sessions',body);assert.equal(refused.status,400,JSON.stringify(refused.body));assert.match(refused.body.error.message,expected);
 }
 fake.feedbackRefused=true;
 const closedApp=await api('POST','/v1/feedback-sessions',{project_id:'factory-demo',platform:'ios',source});assert.equal(closedApp.status,409);assert.equal(closedApp.body.error.code,'app_unavailable');
 fake.feedbackRefused=false;fake.hold=false;
 const asked=await api('POST','/v1/feedback-sessions',{project_id:'factory-demo',platform:'ios',device:'iPhone Test',app:'com.example.trips',source});
 assert.equal(asked.status,201);assert.equal(asked.body.session.state,'open');assert.equal(asked.body.session.job_id,null);
 const opened=fake.requests.filter(r=>r.op==='feedback.open').at(-1);
 assert.deepEqual([opened.requestId,opened.projectId,opened.projectName,opened.platform,opened.device,opened.app,opened.url],[asked.body.session.id,'factory-demo','Factory demo','ios','iPhone Test','com.example.trips',null]);
 const sessionPath='/v1/feedback-sessions/'+asked.body.session.id;
 assert.equal((await api('GET',sessionPath)).body.session.state,'open');
 assert.equal((await send(feedbackFolder(),{session_id:randomUUID()})).status,404);
 const sentFolder=feedbackFolder({notes:[{text:'Bigger title'}]});
 const answer=await send(sentFolder,{session_id:asked.body.session.id,title:'Trips: bigger title'});
 assert.equal(answer.status,201);assert.equal(answer.body.job.title,'Trips: bigger title');
 assert.deepEqual((({state,job_id})=>[state,job_id])((await api('GET',sessionPath)).body.session),['sent',answer.body.job.id]);
 assert.equal((await send(feedbackFolder(),{session_id:asked.body.session.id})).status,409,'a session is sent once');
 const again=await send(sentFolder,{session_id:asked.body.session.id,title:'Trips: bigger title'});assert.equal(again.status,200,'sending again after a lost answer finds the same job');assert.equal(again.body.job.id,answer.body.job.id);
 await waitFor(async()=>(await api('GET','/v1/jobs/'+answer.body.job.id)).body.job.state==='ready_for_review','the asked job to finish');
 const notified=(await api('GET','/v1/notifications')).body.notifications.find(n=>n.job_id===answer.body.job.id);
 assert.deepEqual([notified.channel,notified.source_message_id],['a2a','msg-1'],'the result is announced where the session was asked for');
 const second=await api('POST','/v1/feedback-sessions',{project_id:'factory-demo',platform:'web',url:'https://trips.example/app',source:{...source,source_message_id:'msg-2'}});
 assert.equal((await api('POST','/v1/feedback-sessions/'+second.body.session.id+'/close')).body.session.state,'closed');
 assert.equal((await send(feedbackFolder(),{session_id:second.body.session.id})).status,409);
 // Who makes the changes: whoever asks may name the agent, the app is told, and the job runs on the one the session was sent with.
 for(const [execution,expected] of [['codex',/must be an object/],[{implementer:'pi'},/not available/],[{implementer:'codex',profile:'codex-work'},/profile is not available/]]){
  const refused=await api('POST','/v1/feedback-sessions',{project_id:'factory-demo',platform:'ios',execution,source:{...source,source_message_id:'msg-3'}});assert.equal(refused.status,400);assert.match(refused.body.error.message,expected);
 }
 const named=await api('POST','/v1/feedback-sessions',{project_id:'factory-demo',platform:'ios',execution:{implementer:'codex'},source:{...source,source_message_id:'msg-4'}});
 assert.equal(named.status,201);assert.deepEqual((({implementer,profile})=>[implementer,profile])(fake.requests.filter(r=>r.op==='feedback.open').at(-1)),['codex',undefined]);
 const byCodex=await send(feedbackFolder(),{session_id:named.body.session.id,execution:{implementer:'codex'}});assert.equal(byCodex.status,201);
 assert.equal((await waitFor(()=>fake.requests.find(r=>r.op==='session.start'&&r.jobId===byCodex.body.job.id),'the codex session')).harness,'codex');
 await waitFor(async()=>(await api('GET','/v1/jobs/'+byCodex.body.job.id)).body.job.state==='ready_for_review','the codex job to finish');
 console.log('PASS factory feedback: checked folder, one job per session, notes in the prompt, images in the workspace and never committed, sessions asked through the app, result announced to whoever asked');
}finally{if(factory)await stopFactory(factory);if(fake)await fake.close();rmSync(root,{recursive:true,force:true})}
