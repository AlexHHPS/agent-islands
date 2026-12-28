import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
// The feedback window against a stubbed native side: what it asks the QA service and the factory, and what it shows.
const browser=await chromium.launch({headless:true});
try{
 const page=await browser.newPage({viewport:{width:1512,height:960}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.addInitScript(()=>{window.messages=[];window.webkit={messageHandlers:{native:{postMessage:m=>messages.push(m)}}}});
 await page.goto(pathToFileURL(resolve('ui/index.html')).href);
 await page.evaluate(()=>receiveNative({event:'snapshot',data:{native:true,projects:[],agents:[],profiles:[],binaries:{},docker:{containers:[]}}}));
 // Each request is answered once: the newest one of its kind that has no answer yet.
 const next=async(action,method)=>(await page.waitForFunction(([action,method])=>{window.answered??=new Set();const m=messages.filter(m=>m.action===action&&m.method===method&&!answered.has(m.requestId)).at(-1);if(m)answered.add(m.requestId);return m},[action,method])).jsonValue();
 const answer=(request,fields)=>page.evaluate(([request,fields])=>receiveNative({event:request.action==='factory'?'factoryResult':'operationsResult',data:{requestId:request.requestId,method:request.method,...fields}}),[request,fields]);
 const screen='data:image/svg+xml;base64,'+Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="800"><rect width="400" height="800" fill="#dde"/></svg>').toString('base64');
 const frame=seq=>({id:'s1',seq,image:screen,width:400,height:800,label:'com.example.trips'});
 const session=(extra={})=>({id:'s1',projectId:'trips',projectName:'Trips',platform:'ios',interactive:false,requestId:null,state:'open',items:[],dir:'/qa/feedback/s1',...extra});
 const UDID='11111111-2222-3333-4444-555555555555';
 const targets={ios:{available:true,devices:[{id:UDID,name:'iPhone Test',state:'stopped',detail:'iOS 27.0'}]},android:{available:false,devices:[],message:'adb'}};
 const setup=async(drafts=[],factory={projects:[{id:'trips',name:'Trips'},{id:'portal',name:'Portal'}]})=>{await answer(await next('factory','feedbackOptions'),{result:factory});await answer(await next('operations','feedback.targets'),{result:targets});await answer(await next('operations','feedback.list'),{result:{sessions:drafts}})};
 const point=async(x,y)=>{const box=await page.locator('#feedback-frame').boundingBox();return [box.x+x*box.width/400,box.y+y*box.height/800]};

 // The owner starts a session on the simulator: the device and the app are chosen, the screen appears.
 await page.locator('#open-feedback').click();assert(await page.locator('#feedback-dialog').isVisible());await setup();
 assert.deepEqual(await page.locator('#feedback-project option').allTextContents(),['Trips','Portal']);
 await page.locator('[data-feedback-platform="android"]').click();assert.equal(await page.locator('#feedback-device-hint').textContent(),'No se encontraron las herramientas de Android en este Mac.');
 await page.locator('[data-feedback-platform="ios"]').click();assert(await page.locator('#feedback-web-fields').isHidden());
 assert.equal(await page.locator('#feedback-device option').textContent(),'iPhone Test · iOS 27.0');
 await page.locator('#feedback-app').fill('com.example.trips');await page.locator('#feedback-start').click();
 const open=await next('operations','feedback.open');
 assert.deepEqual(open.params,{platform:'ios',device:UDID,deviceName:'iPhone Test',app:'com.example.trips',mode:'rounds',projectId:'trips',projectName:'Trips'});
 assert.equal(await page.locator('[name="feedback-work"]:checked').inputValue(),'rounds');
 assert((await page.locator('#feedback-status').textContent()).includes('Arrancando el dispositivo'));
 await answer(open,{result:{session:session(),frame:frame(1)}});
 await page.waitForFunction(()=>document.querySelector('#feedback-frame').naturalWidth===400);
 assert.equal(await page.locator('#feedback-where').textContent(),'Trips · iOS');assert(await page.locator('#feedback-modes').isHidden(),'the simulator is used in its own window');
 assert(await page.locator('#feedback-send').isDisabled());assert((await page.locator('#feedback-notes').textContent()).includes('Aún no hay notas'));

 // Drag over a piece of the screen, write, Enter: one note with the region in screen pixels.
 const [x1,y1]=await point(100,200),[x2,y2]=await point(300,320);
 await page.mouse.move(x1,y1);await page.mouse.down();await page.mouse.move((x1+x2)/2,(y1+y2)/2);await page.mouse.move(x2,y2);await page.mouse.up();
 assert(await page.locator('#feedback-note-form').isVisible());assert(await page.locator('#feedback-selection').isVisible());
 await page.locator('#feedback-note').fill('La lista queda cortada');await page.locator('#feedback-note').press('Enter');
 const note=await next('operations','feedback.note');assert.equal(note.params.text,'La lista queda cortada');assert.equal(note.params.seq,1);
 for(const [key,expected] of Object.entries({x:100,y:200,width:200,height:120}))assert(Math.abs(note.params.rect[key]-expected)<=2,key+' '+note.params.rect[key]);
 const item={id:'n1',n:1,text:'La lista queda cortada',label:'com.example.trips',thumb:screen};
 await answer(note,{result:{session:session({items:[item]}),item}});
 await page.waitForFunction(()=>document.querySelector('#feedback-note-form').hidden);
 assert.equal(await page.locator('#feedback-count').textContent(),'1');assert.equal(await page.locator('[data-feedback-text="n1"]').inputValue(),'La lista queda cortada');
 // A click without a drag asks for one; the whole screen can be noted too, and Escape gives up on a note.
 await page.mouse.click(x1,y1);assert((await page.locator('#feedback-status').textContent()).includes('Arrastra'));
 await page.locator('#feedback-whole').click();assert(await page.locator('#feedback-note-form').isVisible());await page.locator('#feedback-note').press('Escape');
 assert(await page.locator('#feedback-note-form').isHidden());assert(await page.locator('#feedback-dialog').isVisible(),'Escape closes the note, not the session');
 await page.locator('[data-feedback-text="n1"]').fill('La lista queda cortada abajo');await page.locator('#feedback-summary').click();
 const edit=await next('operations','feedback.edit');assert.deepEqual(edit.params,{id:'s1',itemId:'n1',text:'La lista queda cortada abajo'});
 await answer(edit,{result:{session:session({items:[{...item,text:'La lista queda cortada abajo'}]})}});

 // Sending: the session's folder goes to the factory as one job; a refusal keeps the notes.
 await page.locator('#feedback-summary').fill('Va bien');await page.locator('#feedback-send').click();
 const finish=await next('operations','feedback.finish');assert.deepEqual(finish.params,{id:'s1',summary:'Va bien'});
 await answer(finish,{result:{dir:'/qa/feedback/s1',notes:1,round:1,session:session()}});
 const job=await next('factory','feedback');assert.deepEqual([job.project,job.dir,job.session,job.mode],['trips','/qa/feedback/s1',undefined,'rounds']);
 await answer(job,{error:'The claude-code harness is not available in Agent Islands right now.'});
 assert.equal(await page.locator('#feedback-status').textContent(),'The claude-code harness is not available in Agent Islands right now.');assert(await page.locator('#feedback-send').isEnabled());
 await page.locator('#feedback-send').click();await answer(await next('operations','feedback.finish'),{result:{dir:'/qa/feedback/s1',notes:1,round:1,session:session()}});
 await answer(await next('factory','feedback'),{result:{job:{id:'JOB-9'},notes:1,round:1,taken:[1]}});
 // The round is marked as sent and the session stays open for more notes; its notes can no longer be edited.
 const marked=await next('operations','feedback.sent');assert.deepEqual(marked.params,{id:'s1',round:1,jobId:'JOB-9',taken:[1]});
 const sentItem={...item,text:'La lista queda cortada abajo',round:1};
 await answer(marked,{result:{session:session({items:[sentItem],rounds:[{round:1,jobId:'JOB-9'}]})}});
 await page.waitForFunction(()=>document.querySelector('#feedback-status').textContent.includes('Ronda 1 enviada: JOB-9'));
 assert(await page.locator('#feedback-dialog').isVisible());assert(await page.locator('#feedback-send').isDisabled(),'nothing new to send');
 assert.equal(await page.locator('[data-feedback-text="n1"]').getAttribute('readonly'),'');assert.equal(await page.locator('[data-feedback-remove]').count(),0);
 await answer(await next('factory','feedbackProgress'),{result:{feedback_id:'s1',mode:'rounds',rounds:[{round:1,notes:[1],state:'working',reply:'',job:{id:'JOB-9',state:'implementing'}}]}});
 await page.waitForFunction(()=>document.querySelector('.fb-state')?.textContent==='Ronda 1 · Trabajando');
 await page.locator('#feedback-end').click();
 const closed=await next('operations','feedback.close');assert.deepEqual(closed.params,{id:'s1'});await answer(closed,{result:{closed:true,state:'sent'}});
 await page.waitForFunction(()=>!document.querySelector('#feedback-sent').hidden);
 assert.equal(await page.locator('#feedback-sent-title').textContent(),'Enviado a la fábrica: JOB-9');assert((await page.locator('#feedback-sent-text').textContent()).startsWith('1 nota · Trips.'));
 await page.locator('#feedback-close').click();assert(!(await page.locator('#feedback-dialog').isVisible()));

 // A session someone asked for opens by itself, on the web page they named, and is used from the window.
 await page.evaluate(()=>receiveNative({event:'feedbackRequest',data:{requestId:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',projectId:'portal',projectName:'Portal',platform:'web',url:'https://portal.example/app'}}));
 assert(await page.locator('#feedback-dialog').isVisible());await setup();
 const asked=await next('operations','feedback.open');
 assert.deepEqual(asked.params,{platform:'web',url:'https://portal.example/app',viewport:'desktop',mode:'rounds',projectId:'portal',projectName:'Portal',requestId:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'});
 await answer(asked,{result:{session:session({id:'s2',projectId:'portal',projectName:'Portal',platform:'web',interactive:true,requestId:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'}),frame:{...frame(1),id:'s2',label:'https://portal.example/app'}}});
 await page.waitForFunction(()=>document.querySelector('#feedback-address').value==='https://portal.example/app');
 assert.equal(await page.locator('[data-feedback-mode="use"]').getAttribute('aria-pressed'),'true');
 await page.mouse.click(...await point(200,400));
 const tap=await next('operations','feedback.action');assert.equal(tap.params.action,'tap');assert(Math.abs(tap.params.x-200)<=2&&Math.abs(tap.params.y-400)<=2);await answer(tap,{result:frame(2)});
 await page.locator('#feedback-frame').press('x');assert.deepEqual((({action,text})=>[action,text])((await next('operations','feedback.action')).params),['text','x'],'typing goes to the product');
 // Control held: the pointer becomes a crosshair, a drag marks a piece and a click takes the whole screen; nothing reaches the product.
 const [c1,d1]=await point(100,200),[c2,d2]=await point(300,320);
 await page.mouse.move(c1,d1);await page.keyboard.down('Control');
 await page.waitForFunction(()=>document.querySelector('#feedback-dialog').dataset.hold==='capture');
 await page.mouse.down();await page.mouse.move((c1+c2)/2,(d1+d2)/2);await page.mouse.move(c2,d2);await page.mouse.up();await page.keyboard.up('Control');
 assert(await page.locator('#feedback-note-form').isVisible(),'Control and a drag start a note');assert(await page.evaluate(()=>!document.querySelector('#feedback-dialog').dataset.hold));
 await page.locator('#feedback-note').press('Escape');assert(await page.locator('#feedback-note-form').isHidden());
 await page.keyboard.down('Control');await page.mouse.click(c1,d1);await page.keyboard.up('Control');
 assert(await page.locator('#feedback-note-form').isVisible(),'Control and a click note the whole screen');await page.locator('#feedback-note').press('Escape');
 assert.equal(await page.evaluate(()=>window.messages.filter(m=>m.params?.action==='tap').length),1,'captures never reach the product');
 await page.locator('#feedback-back').press('c');assert.equal(await page.locator('[data-feedback-mode="capture"]').getAttribute('aria-pressed'),'true','C starts a capture when the product is not being typed into');
 // Closed with no notes: the session is discarded and whoever asked learns that it was closed.
 await page.locator('#feedback-close').click();
 const left=await next('operations','feedback.close');assert.deepEqual(left.params,{id:'s2'});await answer(left,{result:{closed:true,state:'discarded'}});
 assert.equal((await next('factory','feedbackClose')).session,'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');

 // Live: every saved note goes to the agent at once, its state and the agent's answer show on the note, and ending closes the work.
 await page.evaluate(()=>receiveNative({event:'feedbackRequest',data:{requestId:'aaaaaaaa-bbbb-cccc-dddd-ffffffffffff',projectId:'portal',projectName:'Portal',platform:'web',url:'https://portal.example/app',mode:'live',implementer:'codex'}}));
 // Who makes the changes: the project's own comes chosen, whoever asked may name another, and the owner has the last word.
 const who={harnesses:{'claude-code':'available',codex:'available',pi:'missing',vibe:'available',perplexity:'available'},profiles:[{harness:'claude-code',id:'claude-personal',name:'Claude · Personal'},{harness:'claude-code',id:'claude-work',name:'Claude · Trabajo'},{harness:'codex',id:'codex-personal',name:'Codex · Personal'},{harness:'codex',id:'codex-work',name:'Codex · Trabajo'},{harness:'perplexity',id:'perplexity',name:'Perplexity'}],
  projects:[{id:'trips',name:'Trips',harnesses:['claude-code','codex','pi','vibe','perplexity'],implementer:'claude-code',profile:'claude-personal',allowed_profiles:['claude-personal','codex-personal','codex-work','perplexity']},{id:'portal',name:'Portal',harnesses:['claude-code','codex','pi','vibe','perplexity'],implementer:'claude-code',profile:'claude-personal',allowed_profiles:['claude-personal','codex-personal','codex-work','perplexity']}]};
 await setup([],who);const liveOpen=await next('operations','feedback.open');
 assert.deepEqual(await page.locator('#feedback-who option').allTextContents(),['Claude · Personal (el del proyecto)','Codex · Personal','Codex · Trabajo','Perplexity','Mistral Vibe']);
 assert.deepEqual([liveOpen.params.mode,liveOpen.params.implementer,liveOpen.params.profile],['live','codex','codex-personal'],'the agent that was asked for comes chosen, on a profile the project allows');
 const liveSession=(extra={})=>session({id:'s4',projectId:'portal',projectName:'Portal',platform:'web',interactive:true,mode:'live',implementer:'codex',profile:'codex-personal',requestId:'aaaaaaaa-bbbb-cccc-dddd-ffffffffffff',...extra});
 await answer(liveOpen,{result:{session:liveSession(),frame:{...frame(1),id:'s4',label:'https://portal.example/app'}}});
 await page.waitForFunction(()=>document.querySelector('#feedback-address').value==='https://portal.example/app');
 assert(await page.locator('#feedback-summary').isHidden(),'a live session has no closing comment');
 await page.locator('#feedback-whole').click();await page.locator('#feedback-note').fill('El botón más grande');await page.locator('#feedback-note').press('Enter');
 const liveItem={id:'m1',n:1,text:'El botón más grande',label:'portal',thumb:screen};
 await answer(await next('operations','feedback.note'),{result:{session:liveSession({items:[liveItem]}),item:liveItem}});
 const liveFinish=await next('operations','feedback.finish');assert.deepEqual(liveFinish.params,{id:'s4',summary:''});
 await answer(liveFinish,{result:{dir:'/qa/feedback/s4',notes:1,round:1,session:liveSession({items:[liveItem]})}});
 const liveJob=await next('factory','feedback');assert.deepEqual([liveJob.project,liveJob.mode,liveJob.session,liveJob.implementer,liveJob.profile],['portal','live','aaaaaaaa-bbbb-cccc-dddd-ffffffffffff','codex','codex-personal']);
 assert.equal(await page.locator('#feedback-where').textContent(),'Portal · Web · Codex · Personal');
 await answer(liveJob,{result:{job:{id:'JOB-12'},notes:1,round:1,taken:[1]}});
 await answer(await next('operations','feedback.sent'),{result:{session:liveSession({items:[{...liveItem,round:1}],rounds:[{round:1,jobId:'JOB-12'}]})}});
 await answer(await next('factory','feedbackProgress'),{result:{feedback_id:'s4',mode:'live',rounds:[{round:1,notes:[1],state:'working',reply:'',job:{id:'JOB-12',state:'implementing'}}]}});
 await page.waitForFunction(()=>document.querySelector('.fb-state')?.textContent==='Trabajando');
 await answer(await next('factory','feedbackProgress'),{result:{feedback_id:'s4',mode:'live',rounds:[{round:1,notes:[1],state:'done',reply:'He agrandado el botón.',job:{id:'JOB-12',state:'implementing'}}]}});
 await page.waitForFunction(()=>document.querySelector('.fb-reply')?.textContent==='He agrandado el botón.');assert.equal(await page.locator('.fb-state').textContent(),'Hecho');
 await page.locator('#feedback-end').click();
 const ended=await next('factory','feedbackFinish');assert.equal(ended.feedback,'s4');await answer(ended,{result:{closed:true}});
 await answer(await next('operations','feedback.close'),{result:{closed:true,state:'sent'}});
 await page.waitForFunction(()=>!document.querySelector('#feedback-sent').hidden);assert.equal(await page.locator('#feedback-sent-title').textContent(),'Enviado a la fábrica: JOB-12');
 await page.locator('#feedback-close').click();

 // The owner chooses who makes the changes; the choice is remembered for the project.
 await page.locator('#open-feedback').click();await setup([],who);await page.locator('#feedback-who-field').waitFor();
 assert.equal(await page.locator('#feedback-who').inputValue(),'claude-code|claude-personal','the project\'s own agent comes chosen');
 await page.locator('#feedback-who').selectOption('codex|codex-work');await page.locator('#feedback-start').click();
 const chosen=await next('operations','feedback.open');assert.deepEqual([chosen.params.projectId,chosen.params.implementer,chosen.params.profile],['trips','codex','codex-work']);
 await answer(chosen,{error:'No se pudo abrir.'});await page.waitForFunction(()=>!document.querySelector('#feedback-start').disabled);
 assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem('islands.feedbackTargets')).trips.who),'codex|codex-work');
 await page.locator('#feedback-project').selectOption('portal');await page.locator('#feedback-project').selectOption('trips');
 assert.equal(await page.locator('#feedback-who').inputValue(),'codex|codex-work','the last choice for the project comes back');
 await page.locator('#feedback-close').click();

 // Notes left unsent come back as a draft that can be continued.
 await page.locator('#open-feedback').click();await setup([{id:'s3',projectId:'trips',projectName:'Trips',platform:'android',state:'draft',notes:2,live:false}]);
 assert((await page.locator('#feedback-drafts').textContent()).includes('Android · 2 notas'));
 await page.locator('[data-feedback-resume="s3"]').click();assert.deepEqual((await next('operations','feedback.resume')).params,{id:'s3'});
 assert.deepEqual(errors,[]);
 console.log('PASS feedback window: project and device setup, live screen, drag to note with screen coordinates, whole-screen note, edits, send to the factory with a refused attempt, a requested web session used from the window, closing reported, rounds with the session kept open, a live session with state and answer per note, drafts');
}finally{await browser.close()}
