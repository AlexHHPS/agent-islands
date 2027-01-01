import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,realpathSync,writeFileSync,readFileSync,existsSync,rmSync,symlinkSync,renameSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname,resolve} from 'node:path';
import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {openDatabase} from '../factory/server/db.mjs';
import {FactoryStore} from '../factory/server/store.mjs';
import {writeManifest,collectReport} from '../factory/server/artifacts.mjs';
import {sweep,retention} from '../factory/server/cleanup.mjs';
import {references,inspectUsers,classifyUsers} from '../factory/server/workspace-users.mjs';
import {makeRepo,jobBody,writeRegistry,waitFor} from './factory-fake-control.mjs';
import {mergeResult} from '../factory/server/review.mjs';
import {startCleanup} from '../factory/server/cleanup-service.mjs';

const home=realpathSync(mkdtempSync(join(tmpdir(),'cleanup-'))),repo=join(home,'repo');
const head=makeRepo(repo),projects=[{id:'factory-demo',name:'Demo',repo}];
const db=openDatabase(join(home,'factory.sqlite')),store=new FactoryStore(db);
store.syncProjects(projects);
writeRegistry(home,repo);
const git=(cwd,...args)=>execFileSync('git',args,{cwd,stdio:'pipe'}).toString().trim();
const put=(path,data)=>{mkdirSync(dirname(path),{recursive:true});writeFileSync(path,data)};
const old=Date.now()+25*3600000;
const run=async(job,opts={})=>(await sweep({home,store,projects,apply:true,now:old,only:job.id,inspect:async()=>[],...opts}))[0];
function fixture(state,options={}){
 store.createJob(jobBody(options));
 const {id}=store.claimNextJob(process.pid),a=store.attempt(id);
 const root=join(home,'workspaces',a.workspace),dir=join(home,'artifacts',a.workspace);
 git(repo,'worktree','add','-b','job/JOB-'+id,root,head);
 store.updateAttempt(a.id,{baseSha:head});
 if(state==='ready_for_review'){
  store.transition(id,'implementing');
  put(join(root,'change-'+id),'ready');
  git(root,'add','.');
  git(root,'-c','user.name=Test','-c','user.email=t@example.invalid','commit','-m','change');
  const resultSha=git(root,'rev-parse','HEAD');
  store.transition(id,'validating',{resultSha});
  put(join(dir,'diff.patch'),git(root,'diff',head,resultSha));
  put(join(dir,'report/REPORT.md'),'report');
  store.saveArtifacts(a.id,writeManifest(dir,{job_id:'JOB-'+id}));
  store.transition(id,state,{resultSha});
 }else if(state!=='preparing')store.transition(id,state);
 return {id,root,dir,a};
}
let outside,orphan;
try{
 assert.throws(()=>retention({FACTORY_CLEANUP_FAILED_HOURS:'-1'}));
 assert.equal(retention({FACTORY_CLEANUP_CANCELLED_HOURS:'0'}).cancelled,0);
 const ok=fixture('ready_for_review');
 const cli=()=>execFileSync(process.execPath,[resolve('factory/server/cleanup-worker.mjs')],{env:{...process.env,FACTORY_HOME:home,FACTORY_CLEANUP_ENABLED:'1'}}).toString();
 const count=store.events(ok.id).length;
 assert.match(cli(),/retiraría 1/);
 assert.equal(store.events(ok.id).length,count);
 assert(existsSync(ok.root));
 assert.equal((await run(ok)).reason,'retirado');
 assert.equal((await run(ok)).reason,'sin carpeta');
 assert.equal(readFileSync(join(ok.dir,'report/REPORT.md'),'utf8'),'report');
 assert(readFileSync(join(ok.dir,'diff.patch'),'utf8').includes('ready'));
 assert.equal(git(repo,'rev-parse','job/JOB-'+ok.id),store.job(ok.id).result_sha);
 assert.equal((await mergeResult(projects[0],store.job(ok.id))).merged,true);
 assert(!existsSync(ok.root));

 const bad=fixture('failed'),bin=Buffer.from([0,255,1,2]);
 const tracked=join(bad.root,'package.json');
 put(tracked,bin);git(bad.root,'add','package.json');put(tracked,Buffer.from([0,3]));
 put(join(bad.root,'new dir/new.bin'),bin);
 put(join(bad.root,'.gitignore'),'screenshots/\ncustom/\n');
 put(join(bad.root,'screenshots/a.png'),bin);
 put(join(bad.root,'custom/b.png'),bin);
 projects[0].cleanupCaptureDirs=['custom/','screenshots/'];
 assert.match((await run(bad,{now:Date.now()})).reason,/retener/);
 assert.match((await run(bad,{copy(){throw Error('disk full')}})).reason,/disk full/);
 assert.match((await run(bad,{copy(from,to){put(to,'corrupt')}})).reason,/Verification failed/);
 assert(existsSync(bad.root));
 let scans=0;
 assert.match((await run(bad,{inspect:async()=>++scans===2?[{name:'reader'}]:[]})).reason,/nuevos procesos/);
 const saved=store.artifacts(bad.id);
 assert(saved.length>4);
 assert.equal((await run(bad,{copy(){throw Error('must reuse verified copy')}})).reason,'retirado');
 const artifact=path=>join(bad.dir,saved.find(r=>r.path.endsWith('/'+path)).path);
 for(const path of ['screenshots/a.png','custom/b.png','new dir/new.bin'])assert.deepEqual(readFileSync(artifact('files/'+path)),bin);
 const restore=join(home,'restore');
 git(repo,'worktree','add','--detach',restore,head);
 git(restore,'apply','--index',artifact('staged.patch'));
 assert.deepEqual(readFileSync(join(restore,'package.json')),bin);
 git(restore,'apply',artifact('working.patch'));
 assert.deepEqual(readFileSync(join(restore,'package.json')),Buffer.from([0,3]));
 git(repo,'worktree','remove','--force',restore);
 assert.equal(store.job(bad.id).state,'failed');
 assert.equal(store.events(bad.id).at(-1).type,'cleanup.removed');
 assert.equal(store.artifacts(bad.id).length,saved.length);
 delete projects[0].cleanupCaptureDirs;

 const live=fixture('failed',{live:true});
 assert.match((await run(live)).reason,/en vivo/);
 store.closeLive(live.id,2);
 store.addRound({feedback_id:'qa',round:1,job_id:live.id,mode:'live',state:'working',notes:[],prompt:'note'});
 assert.match((await run(live)).reason,/ronda/);
 const previous=fixture('ready_for_review');
 const chain=fixture('failed',{after_job:previous.id});
 const active=fixture('preparing',{after_job:chain.id});
 assert.match((await run(previous)).reason,/after_job/);
 assert.match((await run(active)).reason,/preparing/);
 store.transition(active.id,'cancelled');
 assert.equal((await run(previous)).reason,'retirado');
 const unclosed=fixture('cancelled');
 store.saveSession(unclosed.a.id,{sessionId:'open',harness:'codex',state:'running'});
 assert.match((await run(unclosed)).reason,/sin cierre/);
 store.markSessionClosed('open');
 assert.equal((await run(unclosed)).reason,'retirado');
 const nested=fixture('failed');
 put(join(nested.root,'.gitignore'),'vendor/\n');
 put(join(nested.root,'vendor/unrelated/.git'),'foreign repository');
 assert.match((await run(nested)).reason,/Nested repository/);
 const locked=fixture('ready_for_review');
 git(repo,'worktree','lock',locked.root);
 assert.match((await run(locked)).reason,/locked/);
 const unsafe=fixture('cancelled');
 const other=join(home,'other');
 renameSync(unsafe.root,other);symlinkSync(other,unsafe.root);
 assert.match((await run(unsafe)).reason,/Unsafe link/);
 assert(existsSync(join(other,'package.json')));
 const trick=fixture('failed');
 symlinkSync(other,join(trick.root,'screenshots'));
 assert.match((await run(trick)).reason,/Unsafe link/);
 const broken=fixture('ready_for_review');
 put(join(broken.dir,'diff.patch'),'corrupted');
 assert.match((await run(broken)).reason,/Verification failed/);
 assert(existsSync(broken.root));
 const report=join(home,'report-test');
 put(join(report,'.factory-report/REPORT.md'),'hello');
 put(join(home,'not-dir'),'file');
 assert.throws(()=>collectReport(report,join(home,'not-dir')));
 assert(existsSync(join(report,'.factory-report/REPORT.md')));

 const cancel=fixture('cancelled');
 const stale=[{pid:999,name:'com.docke',cwd:false}];
 assert.deepEqual(classifyUsers(cancel.root,stale,[]),[]);
 for(const mount of [cancel.root,dirname(cancel.root),join(cancel.root,'dir')])
  assert.equal(classifyUsers(cancel.root,stale,[mount])[0].name,'Docker mount');
 assert.equal(classifyUsers(cancel.root,[{pid:888,name:'reader',cwd:false}],[]).length,1);
 const data='p123\0cworker\0\nfcwd\0n'+cancel.root+'-other\0\nf5\0n'+cancel.root+'/file\0';
 assert.deepEqual(references(data,cancel.root),[{name:'worker',pid:123,cwd:false}]);
 const child="process.on('SIGTERM',()=>{});console.log('ready');setTimeout(()=>{},60000)";
 outside=spawn(process.execPath,['-e',child],{cwd:home,stdio:['ignore','pipe','ignore']});
 await once(outside.stdout,'data');
 // A separate launcher exits before the scan. Its detached child is not
 // in the runner's process group and deliberately ignores SIGTERM.
 const launcher="const c=require('child_process').spawn(process.execPath,['-e',process.argv[1]],{detached:true,stdio:['ignore','pipe','ignore']});c.stdout.once('data',()=>{console.log(c.pid);process.exit()})";
 orphan=Number(execFileSync(process.execPath,['-e',launcher,child],{cwd:cancel.root}).toString());
 assert(orphan>1);
 const preview=await run(cancel,{now:Date.now(),apply:false,inspect:inspectUsers});
 assert.deepEqual(preview.pids,[orphan]);
 process.kill(orphan,0);
 const stopped=await run(cancel,{now:Date.now(),inspect:inspectUsers});
 assert.match(stopped.reason,/retener/);
 assert.throws(()=>process.kill(orphan,0),{code:'ESRCH'});orphan=null;
 process.kill(outside.pid,0);
 assert(existsSync(cancel.root));
 assert.equal((await run(cancel)).reason,'retirado');
 const serviceJob=fixture('ready_for_review');
 const logs=[];
 const service=startCleanup(home,msg=>logs.push(msg),false);
 try{await waitFor(()=>logs.some(s=>s.includes('JOB-'+serviceJob.id)),'worker preview',30000)}
 finally{service.stop()}
 assert(existsSync(serviceJob.root));
 const enabled=startCleanup(home,msg=>logs.push(msg),true);
 try{
  await waitFor(()=>store.events(serviceJob.id).some(e=>e.type==='cleanup.removed'),'worker cleanup',30000);
  assert(!existsSync(serviceJob.root));
  await waitFor(()=>logs.some(s=>s.includes('retirado')),'worker finished',60000);
 }finally{enabled.stop()}
 console.log('PASS factory cleanup: read-only preview, retention, recovery, Git restore, review, leases, live rounds, chains, symlinks, orphan and worker');
}finally{
 if(outside)outside.kill('SIGKILL');
 if(orphan>1)try{process.kill(orphan,'SIGKILL')}catch{}
 db.close();rmSync(home,{recursive:true,force:true});
}
