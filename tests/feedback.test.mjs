import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync,chmodSync,mkdirSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {execFileSync} from 'node:child_process';
import {deflateSync} from 'node:zlib';
import {chromium} from 'playwright';
import {QAService} from '../qa/service.mjs';
import {imageSize} from '../qa/feedback.mjs';
import {readFeedback,feedbackJob} from '../factory/server/feedback.mjs';

// Fixture assertions use Spanish independently of the calling harness locale.
process.env.AGENT_ISLANDS_LANGUAGE='es';

// A plain PNG of one colour, large enough to be cropped like a phone screen.
function png(width,height,[r,g,b]){
 const row=Buffer.alloc(width*3+1);for(let x=0;x<width;x++){row[1+x*3]=r;row[2+x*3]=g;row[3+x*3]=b}
 const table=Array.from({length:256},(_,n)=>{let c=n;for(let k=0;k<8;k++)c=c&1?0xedb88320^(c>>>1):c>>>1;return c>>>0});
 const crc=data=>{let c=0xffffffff;for(const byte of data)c=table[(c^byte)&255]^(c>>>8);return (c^0xffffffff)>>>0};
 const chunk=(type,data)=>{const body=Buffer.concat([Buffer.from(type),data]),size=Buffer.alloc(4),sum=Buffer.alloc(4);size.writeUInt32BE(data.length);sum.writeUInt32BE(crc(body));return Buffer.concat([size,body,sum])};
 const header=Buffer.alloc(13);header.writeUInt32BE(width,0);header.writeUInt32BE(height,4);header[8]=8;header[9]=2;
 return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),chunk('IDAT',deflateSync(Buffer.concat(Array(height).fill(row)))),chunk('IEND',Buffer.alloc(0))]);
}

const root=mkdtempSync(join(tmpdir(),'islands-feedback-')),bin=join(root,'bin'),log=join(root,'calls.log');
mkdirSync(bin);writeFileSync(join(root,'profiles.json'),'[]');
writeFileSync(join(root,'phone.png'),png(400,800,[20,120,200]));
execFileSync('/usr/bin/sips',['-s','format','jpeg',join(root,'phone.png'),'--out',join(root,'phone.jpg')],{stdio:'ignore'});
const UDID='11111111-2222-3333-4444-555555555555';
// Stand-ins for the simulator and emulator tools: they record how they were called and answer like the real ones.
const fake=(name,lines)=>{
 writeFileSync(join(bin,name),['#!/usr/bin/env node','const fs=require("fs"),a=process.argv.slice(2),root='+JSON.stringify(root)+';','fs.appendFileSync('+JSON.stringify(log)+','+JSON.stringify(name)+'+" "+a.join(" ")+"\\n");',...lines].join('\n')+'\n');
 chmodSync(join(bin,name),0o755);process.env['AGENT_ISLANDS_'+name.toUpperCase()]=join(bin,name);
};
fake('xcrun',[
 'const cmd=a[1];',
 'if(cmd==="list")console.log(JSON.stringify({devices:{"com.apple.CoreSimulator.SimRuntime.iOS-27-0":[{udid:"'+UDID+'",name:"iPhone Test",state:"Shutdown"}]}}));',
 'else if(cmd==="io")fs.copyFileSync(root+"/phone.jpg",a.at(-1));',
 'else if(cmd==="listapps")console.log(JSON.stringify({a:{ApplicationType:"User",CFBundleIdentifier:"com.example.trips",CFBundleDisplayName:"Trips"},b:{ApplicationType:"System",CFBundleIdentifier:"com.apple.mobilesafari"}}));',
]);
fake('adb',[
 'const rest=a[0]==="-s"?a.slice(2):a;',
 'if(rest[0]==="devices")console.log("List of devices attached\\n"+(fs.existsSync(root+"/emulator-running")?"emulator-5554\\tdevice\\n":""));',
 'else if(rest[0]==="emu")console.log("Pixel_Test\\nOK");',
 'else if(rest[0]==="exec-out")process.stdout.write(fs.readFileSync(root+"/phone.png"));',
 'else if(rest.join(" ")==="shell getprop sys.boot_completed")console.log("1");',
 'else if(rest.slice(0,3).join(" ")==="shell cmd package")console.log(rest.at(-1)==="com.example.trips"?"priority=0 preferredOrder=0\\ncom.example.trips/.MainActivity":"No activity found");',
 'else if(rest.slice(0,3).join(" ")==="shell pm list")console.log("package:com.example.trips\\npackage:com.example.other");',
]);
fake('emulator',['if(a[0]==="-list-avds")console.log("Pixel_Test");else fs.writeFileSync(root+"/emulator-running","1");']);
fake('open',[]);
// AXe is optional: it answers only once the test says it is installed.
fake('axe',['if(!fs.existsSync(root+"/axe-on"))process.exit(1);','if(a.includes("displays"))console.log(JSON.stringify({data:{result:{activeScreen:{scale:2,width:200,height:400}}}}));']);
const calls=()=>readFileSync(log,'utf8').split('\n').filter(Boolean);

const server=createServer((req,res)=>{res.setHeader('content-type','text/html');res.end('<!doctype html><style>body{margin:0;font:24px sans-serif}#save{position:absolute;left:100px;top:200px;width:300px;height:80px;background:#c33;color:#fff}</style><h1>Viaje a Cádiz</h1><button id="save" onclick="document.querySelector(\'h1\').textContent=\'Guardado\'">Guardar</button>')});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const launch={chromium:{launch:options=>chromium.launch({...options,headless:true})}};
let service=new QAService(root,launch);
try{
 // Web: the page is live, a click reaches it, and a note keeps the piece of screen the owner marked.
 const url='http://127.0.0.1:'+server.address().port+'/viaje';
 await assert.rejects(service.dispatch('feedback.open',{projectId:'trips',platform:'web',url:'file:///etc/passwd'}),/HTTP/);
 await assert.rejects(service.dispatch('feedback.open',{platform:'web',url}),/proyecto/);
 const web=await service.dispatch('feedback.open',{projectId:'trips',projectName:'Trips',platform:'web',url});
 const id=web.session.id;assert.equal(web.session.interactive,true);assert.equal(web.frame.width,1280);assert(web.frame.image.startsWith('data:image/jpeg'));assert(web.frame.label.endsWith('/viaje'));
 await assert.rejects(service.dispatch('feedback.note',{id,seq:web.frame.seq,rect:{x:100,y:200,width:300,height:80},text:'  '}),/comentario/);
 await assert.rejects(service.dispatch('feedback.note',{id,seq:web.frame.seq,rect:{x:100,y:200,width:3,height:3},text:'Demasiado pequeño'}),/más grande/);
 const first=await service.dispatch('feedback.note',{id,seq:web.frame.seq,rect:{x:100,y:200,width:300,height:80},text:'Este botón debería ser verde'});
 const dir=first.session.dir;assert.deepEqual(imageSize(readFileSync(join(dir,first.item.crop))),{width:300,height:80},'the crop is the marked piece');
 assert.deepEqual(imageSize(readFileSync(join(dir,first.item.shot))),{width:1280,height:800},'the whole screen is kept beside it');
 assert(first.session.items[0].thumb.startsWith('data:image/jpeg'));assert.equal(statSync(join(dir,first.item.crop)).mode&0o777,0o600);
 const after=await service.dispatch('feedback.action',{id,action:'tap',x:250,y:240});
 assert(after.seq>web.frame.seq,'the page changed after the click');assert.equal(await service.feedback.live.get(id).driver.page.locator('h1').textContent(),'Guardado');
 await assert.rejects(service.dispatch('feedback.action',{id,action:'navigate',url:'file:///etc/passwd'}),/HTTP/);
 await assert.rejects(service.dispatch('feedback.action',{id,action:'tap',x:'a',y:1}),/Punto/);
 const whole=await service.dispatch('feedback.note',{id,seq:after.seq,text:'El título debería decir a dónde vas\nen dos líneas'});
 assert.equal(whole.item.rect,null);assert.deepEqual(imageSize(readFileSync(join(dir,whole.item.crop))),{width:1280,height:800});
 await assert.rejects(service.dispatch('feedback.note',{id,seq:999,rect:{x:10,y:10,width:50,height:50},text:'Pantalla que ya no está'}),/ya no está disponible/);
 assert.deepEqual(await service.dispatch('feedback.hold',{id,seq:after.seq}),{held:after.seq});
 const extra=await service.dispatch('feedback.note',{id,rect:{x:1200,y:700,width:500,height:500},text:'Sobra'});
 assert.deepEqual(extra.item.rect,{x:1200,y:700,width:80,height:100},'a region is kept inside the screen');
 await service.dispatch('feedback.edit',{id,itemId:extra.item.id,remove:true});assert(!existsSync(join(dir,extra.item.crop)));
 const edited=await service.dispatch('feedback.edit',{id,itemId:first.item.id,text:'Este botón debería ser verde, como el resto'});assert.equal(edited.session.items.length,2);
 await assert.rejects(service.dispatch('feedback.edit',{id,itemId:extra.item.id,text:'x'}),/ya no existe/);
 const ready=await service.dispatch('feedback.finish',{id,summary:'Va por buen camino'});assert.equal(ready.notes,2);assert.equal(ready.session.state,'ready');
 // The folder is exactly what the factory accepts and turns into a job.
 const accepted=readFeedback(join(root,'feedback'),ready.dir),job=feedbackJob(accepted);
 assert.deepEqual(accepted.notes.map(n=>n.n),[1,2]);assert(job.prompt.includes('Este botón debería ser verde, como el resto')&&job.prompt.includes('.factory-input/crop-01.png')&&job.prompt.includes('Va por buen camino'));
 assert(job.title.startsWith('Feedback (web): Este botón'));assert(!readFileSync(join(ready.dir,'FEEDBACK.md'),'utf8').includes('crop-03.png'),'a removed note is not sent');
 assert.throws(()=>readFeedback(join(root,'feedback'),root),/Agent Islands wrote/);
 assert.equal((await service.dispatch('feedback.list',{})).sessions[0].notes,2);
 assert.deepEqual(await service.dispatch('feedback.close',{id,sent:true,jobId:'JOB-7'}),{closed:true,state:'sent'});
 assert.equal(service.get('feedback',id).jobId,'JOB-7');assert.equal((await service.dispatch('feedback.list',{})).sessions.length,0);
 await assert.rejects(service.dispatch('feedback.frame',{id}),/Reanúdala/);

 // iOS: the simulator is booted and the app launched; the screen is shown and captured, taps stay in the Simulator.
 const targets=await service.dispatch('feedback.targets',{});
 assert.deepEqual(targets.ios.devices,[{id:UDID,name:'iPhone Test',state:'stopped',detail:'iOS 27.0'}]);
 assert.deepEqual(targets.android.devices,[{id:'avd:Pixel_Test',name:'Pixel_Test',state:'stopped',detail:'AVD'}]);
 assert.deepEqual((await service.dispatch('feedback.apps',{platform:'ios',device:UDID})).apps,[{id:'com.example.trips',name:'Trips'}]);
 await assert.rejects(service.dispatch('feedback.open',{projectId:'trips',platform:'ios',device:UDID,app:'com.example; rm -rf'}),/no válido/);
 // A device that takes longer to start than one request may last answers "opening"; asking again gives the session.
 process.env.AGENT_ISLANDS_FEEDBACK_OPEN_WAIT='1';
 const slow=await service.dispatch('feedback.open',{projectId:'trips',platform:'ios',device:UDID,deviceName:'iPhone Test',app:'com.example.trips',requestId:'asked-1'});
 delete process.env.AGENT_ISLANDS_FEEDBACK_OPEN_WAIT;
 assert.equal(slow.opening,true);assert.equal((await service.dispatch('feedback.list',{})).sessions.find(s=>s.id===slow.session.id).live,true);
 const ios=await service.dispatch('feedback.wait',{id:slow.session.id});
 assert.equal(ios.session.interactive,false);assert.deepEqual([ios.frame.width,ios.frame.height],[400,800]);assert.equal(ios.session.requestId,'asked-1');
 for(const expected of ['xcrun simctl boot '+UDID,'xcrun simctl bootstatus '+UDID+' -b','open -a Simulator --args -CurrentDeviceUDID '+UDID,'xcrun simctl launch '+UDID+' com.example.trips'])assert(calls().includes(expected),expected);
 await assert.rejects(service.dispatch('feedback.action',{id:ios.session.id,action:'tap',x:10,y:10}),/Simulador/);
 // With AXe the same simulator is used from the window: touches travel in points, not in the pixels of the capture.
 writeFileSync(join(root,'axe-on'),'1');const simulator=service.feedback.live.get(ios.session.id).driver;await simulator.touch();
 assert.equal((await service.dispatch('feedback.get',{id:ios.session.id})).session.interactive,true);
 await service.dispatch('feedback.action',{id:ios.session.id,action:'tap',x:120,y:300});assert(calls().includes('axe tap -x 60 -y 150 --udid '+UDID));
 await service.dispatch('feedback.action',{id:ios.session.id,action:'swipe',x1:200,y1:600,x2:200,y2:200,ms:300});assert(calls().includes('axe swipe --start-x 100 --start-y 300 --end-x 100 --end-y 100 --duration 0.3 --udid '+UDID));
 await service.dispatch('feedback.action',{id:ios.session.id,action:'text',text:'hola mundo'});assert(calls().includes('axe type --stdin --udid '+UDID));
 await service.dispatch('feedback.action',{id:ios.session.id,action:'key',key:'Enter'});assert(calls().includes('axe key 40 --udid '+UDID));
 const phone=await service.dispatch('feedback.note',{id:ios.session.id,seq:(await service.dispatch('feedback.frame',{id:ios.session.id,since:0})).seq,rect:{x:50,y:100,width:200,height:120},text:'La lista queda cortada'});
 assert.deepEqual(imageSize(readFileSync(join(phone.session.dir,phone.item.crop))),{width:200,height:120});assert.equal(phone.item.label,'com.example.trips');

 // Android: a stopped emulator is started, the app launched, and what the owner does reaches the device.
 const android=await service.dispatch('feedback.open',{projectId:'trips',platform:'android',device:'avd:Pixel_Test',deviceName:'Pixel_Test',app:'com.example.trips'});
 assert.equal(android.session.interactive,true);assert.equal(android.session.target.device,'emulator-5554');assert.deepEqual([android.frame.width,android.frame.height],[400,800]);
 assert(calls().includes('emulator -avd Pixel_Test'));assert(calls().includes('adb -s emulator-5554 shell am start -n com.example.trips/.MainActivity'));
 await assert.rejects(service.dispatch('feedback.open',{projectId:'trips',platform:'web',url}),/dos sesiones/);
 const droid={id:android.session.id};
 await service.dispatch('feedback.action',{...droid,action:'tap',x:120.4,y:300});assert(calls().includes('adb -s emulator-5554 shell input tap 120 300'));
 await service.dispatch('feedback.action',{...droid,action:'swipe',x1:200,y1:600,x2:200,y2:200,ms:300});assert(calls().includes('adb -s emulator-5554 shell input swipe 200 600 200 200 300'));
 await service.dispatch('feedback.action',{...droid,action:'text',text:"it's a trip; reboot"});assert(calls().includes("adb -s emulator-5554 shell input text 'it'\\''s%sa%strip;%sreboot'"),'typed text reaches the device quoted');
 await service.dispatch('feedback.action',{...droid,action:'text',text:' '});assert(calls().includes("adb -s emulator-5554 shell input text '%s'"),'a space is typed like any other key');
 await service.dispatch('feedback.action',{...droid,action:'back'});assert(calls().includes('adb -s emulator-5554 shell input keyevent 4'));
 await assert.rejects(service.dispatch('feedback.action',{...droid,action:'navigate',url:"https://x.test/' ; reboot"}),/no válida/);
 assert.deepEqual((await service.dispatch('feedback.apps',{platform:'android',device:'emulator-5554'})).apps.map(a=>a.id),['com.example.other','com.example.trips']);
 assert.deepEqual(await service.dispatch('feedback.close',droid),{closed:true,state:'discarded'},'a session with no notes leaves nothing behind');assert(!existsSync(android.session.dir));

 // A work session: notes go to the factory in rounds while the session stays open, and a sent note is no longer edited.
 const work=await service.dispatch('feedback.open',{projectId:'trips',projectName:'Trips',platform:'web',url,mode:'live'});
 const wid=work.session.id;assert.equal(work.session.mode,'live');
 const one=await service.dispatch('feedback.note',{id:wid,seq:work.frame.seq,rect:{x:100,y:200,width:300,height:80},text:'Primera nota'});
 const round1=await service.dispatch('feedback.finish',{id:wid});assert.deepEqual([round1.round,round1.notes],[1,1]);
 assert.equal(readFeedback(join(root,'feedback'),round1.dir).round,1);
 await assert.rejects(service.dispatch('feedback.sent',{id:wid,round:5,jobId:'JOB-1'}),/no está preparada/);
 const marked1=await service.dispatch('feedback.sent',{id:wid,round:1,jobId:'JOB-1',taken:[1]});
 assert.equal(marked1.session.items[0].round,1);assert.equal(marked1.session.state,'open');assert.deepEqual(marked1.session.rounds.map(r=>[r.round,r.jobId]),[[1,'JOB-1']]);
 await assert.rejects(service.dispatch('feedback.edit',{id:wid,itemId:one.item.id,text:'Otra cosa'}),/ya se envió/);
 await assert.rejects(service.dispatch('feedback.finish',{id:wid}),Error,'nothing new to send');
 await service.dispatch('feedback.note',{id:wid,text:'Segunda nota'});
 const round2=await service.dispatch('feedback.finish',{id:wid});assert.deepEqual([round2.round,round2.notes],[2,1]);
 const second=readFeedback(join(root,'feedback'),round2.dir);assert.equal(second.round,2);assert.deepEqual(second.notes.map(n=>[n.n,n.text]),[[2,'Segunda nota']],'a round carries only its notes, numbered as in the session');
 assert(feedbackJob(second,undefined,'rounds').prompt.includes('round 2'));
 await service.dispatch('feedback.sent',{id:wid,round:2,jobId:'JOB-1',taken:[2]});
 assert.equal((await service.dispatch('feedback.list',{})).sessions.find(s=>s.id===wid).mode,'live');
 assert.deepEqual(await service.dispatch('feedback.close',{id:wid}),{closed:true,state:'sent'},'a session whose notes all went out is sent, not a draft');

 // Notes survive the service: the session comes back as a draft that can be resumed or sent as it is.
 await service.close();service=new QAService(root,launch);
 const drafts=(await service.dispatch('feedback.list',{})).sessions;assert.deepEqual(drafts.map(d=>[d.platform,d.state,d.notes,d.live]),[['ios','draft',1,false]]);
 const resumed=await service.dispatch('feedback.resume',{id:ios.session.id});assert.equal(resumed.session.state,'open');assert.equal(resumed.session.items[0].text,'La lista queda cortada');
 assert.deepEqual(await service.dispatch('feedback.close',{id:ios.session.id}),{closed:true,state:'draft'});
 assert.equal((await service.dispatch('feedback.finish',{id:ios.session.id})).notes,1,'a draft can be sent without reopening the product');
 assert.deepEqual(await service.dispatch('feedback.close',{id:ios.session.id,discard:true}),{closed:true,state:'discarded'});
 console.log('PASS feedback sessions: live web page with clicks, notes with crop and whole screen, edits, folder the factory accepts, iOS simulator boot/launch/capture, Android emulator start/launch/input with quoted text, session limit, drafts and resume, rounds sent while the session stays open');
}finally{if(service.db.isOpen)await service.close();server.closeAllConnections();await new Promise(r=>server.close(r));rmSync(root,{recursive:true,force:true})}
