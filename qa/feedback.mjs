// Feedback sessions: the owner uses a product (a web page, an iOS simulator or an Android emulator) and leaves notes,
// each tied to the piece of screen it is about. The notes and their images end as one folder a coding job can read.
import {t} from './i18n.mjs';
import {execFile,spawn} from 'node:child_process';
import {mkdirSync,writeFileSync,readFileSync,existsSync,rmSync,copyFileSync,chmodSync} from 'node:fs';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {randomUUID,createHash} from 'node:crypto';

const MAX_NOTES=60,MAX_SESSIONS=2,KEPT_FRAMES=6,IDLE_SECONDS=30*60;
const PLATFORMS=['web','ios','android'];
const VIEWPORTS={desktop:{width:1280,height:800},mobile:{width:390,height:844}};
const check=(ok,message)=>{if(!ok)throw Error(message)};
const stamp=()=>Date.now()/1000;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const clean=(value,max)=>String(value??'').trim().slice(0,max);
// What the owner types reaches the product as typed: a space is a key like any other.
const typed=(value,max)=>String(value??'').slice(0,max);
const openWait=()=>Number(process.env.AGENT_ISLANDS_FEEDBACK_OPEN_WAIT)||90000;
const pad=n=>String(n).padStart(2,'0');
const webLabel=raw=>{try{const u=new URL(raw);return u.origin+u.pathname}catch{return ''}};

// The Android tools live in the SDK folder when they are not on the PATH the app was started with.
function androidTool(relative,name){
 for(const root of [process.env.ANDROID_HOME,process.env.ANDROID_SDK_ROOT,join(homedir(),'Library/Android/sdk')])if(root&&existsSync(join(root,relative)))return join(root,relative);
 return name;
}
// AXe sends touches to an iOS simulator. It is optional: without it a simulator is shown and captured, not used.
function axeTool(){
 for(const path of [join(homedir(),'Library/Application Support/Agent Islands/tools/axe/axe'),'/opt/homebrew/bin/axe','/usr/local/bin/axe'])if(existsSync(path))return path;
 return 'axe';
}
const tool=name=>process.env['AGENT_ISLANDS_'+name.toUpperCase()]||({axe:axeTool(),xcrun:'/usr/bin/xcrun',sips:'/usr/bin/sips',open:'/usr/bin/open',plutil:'/usr/bin/plutil',adb:androidTool('platform-tools/adb','adb'),emulator:androidTool('emulator/emulator','emulator')})[name];
function run(name,args,{timeout=20000,input}={}){
 return new Promise((resolve,reject)=>{
  const child=execFile(tool(name),args.map(String),{timeout,maxBuffer:96*1024*1024,encoding:'buffer'},(error,stdout,stderr)=>{
   if(!error)return resolve(stdout);
   const missing=error.code==='ENOENT';
   reject(Object.assign(Error(missing?t('No se encontró {0} en este Mac.',name):clean(String(stderr)||error.message,300)),{missing}));
  });
  if(input!==undefined)child.stdin.end(input);
 });
}

/** Width and height of a PNG or JPEG, read from its header. */
export function imageSize(data){
 if(data.length>24&&data.readUInt32BE(0)===0x89504e47)return {width:data.readUInt32BE(16),height:data.readUInt32BE(20)};
 check(data.length>4&&data[0]===0xff&&data[1]===0xd8,t('La captura no es una imagen válida.'));
 for(let at=2;at+9<data.length;){
  if(data[at]!==0xff){at++;continue}
  const marker=data[at+1];
  if(marker>=0xc0&&marker<=0xcf&&![0xc4,0xc8,0xcc].includes(marker))return {width:data.readUInt16BE(at+7),height:data.readUInt16BE(at+5)};
  at+=2+data.readUInt16BE(at+2);
 }
 throw Error(t('La captura no es una imagen válida.'));
}
async function cropImage(from,to,rect){
 await run('sips',[...(rect?['-c',rect.height,rect.width,'--cropOffset',rect.y,rect.x]:[]),'-s','format','png',from,'--out',to]);
 chmodSync(to,0o600);
}
async function thumbnail(from,to){await run('sips',['-Z',520,'-s','format','jpeg','-s','formatOptions',70,from,'--out',to]);chmodSync(to,0o600)}

// A target shows a product and takes what the owner does to it. Coordinates are pixels of the frame it returns.
class WebTarget{
 constructor(service,record){Object.assign(this,{service,record,interactive:true,interval:350})}
 authFile(){const dir=join(this.service.root,'feedback-auth');mkdirSync(dir,{recursive:true,mode:0o700});return join(dir,createHash('sha256').update(this.record.projectId+'\n'+new URL(this.record.target.url).origin).digest('hex').slice(0,28)+'.json')}
 async open(){
  const target=this.record.target;let url;
  try{url=new URL(target.url)}catch{throw Error(t('Usa una dirección HTTP o HTTPS.'))}
  check(['http:','https:'].includes(url.protocol)&&!url.username&&!url.password,t('Usa una dirección HTTP o HTTPS.'));
  this.size=VIEWPORTS[target.viewport]||VIEWPORTS.desktop;
  this.browser=await (await this.service.browser()).launch(this.service.browserOptions());
  try{
   // What the owner signs in to stays with this project and site, so the next session opens signed in.
   const auth=this.authFile();
   this.context=await this.browser.newContext({...(existsSync(auth)?{storageState:auth}:{}),viewport:this.size,deviceScaleFactor:1});
   this.page=await this.context.newPage();this.context.on('page',page=>{this.page=page;page.once('close',()=>{this.page=this.context.pages().filter(p=>!p.isClosed()).at(-1)||this.page})});
   await this.page.goto(url.href,{waitUntil:'domcontentloaded',timeout:30000});
  }catch(error){await this.browser.close().catch(()=>{});throw error}
 }
 async shot(file){await this.page.screenshot({type:'jpeg',quality:82,path:file,timeout:8000});return {...(this.page.viewportSize()||this.size)}}
 async label(){return webLabel(this.page.url())}
 async act(v){
  const a=v.action,page=this.page;
  if(a==='tap')await page.mouse.click(v.x,v.y);
  else if(a==='scroll')await page.mouse.wheel(v.dx,v.dy);
  else if(a==='swipe')await page.mouse.wheel(v.x1-v.x2,v.y1-v.y2);
  else if(a==='text')await page.keyboard.insertText(typed(v.text,4000));
  else if(a==='key'){check(/^(?:(?:Control|Meta|Alt|Shift)\+)*(?:Enter|Tab|Escape|Backspace|Delete|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|[acvxz])$/.test(v.key),t('Tecla no admitida.'));await page.keyboard.press(v.key)}
  else if(a==='navigate'){let u;try{u=new URL(v.url)}catch{throw Error(t('Usa una dirección HTTP o HTTPS.'))}check(['http:','https:'].includes(u.protocol)&&!u.username&&!u.password,t('Usa una dirección HTTP o HTTPS.'));await page.goto(u.href,{waitUntil:'domcontentloaded',timeout:30000})}
  else if(a==='back')await page.goBack({waitUntil:'domcontentloaded',timeout:15000});
  else if(a==='reload')await page.reload({waitUntil:'domcontentloaded',timeout:15000});
  else throw Error(t('Acción no disponible en este destino.'));
 }
 async close(){try{await this.context?.storageState({path:this.authFile()});chmodSync(this.authFile(),0o600)}catch{}await this.browser?.close().catch(()=>{})}
}

// HID usage codes of the keys a session passes on.
const IOS_KEYS={Enter:40,Escape:41,Backspace:42,Tab:43,Delete:76,ArrowRight:79,ArrowLeft:80,ArrowDown:81,ArrowUp:82};
class IOSTarget{
 // simctl shows the screen but cannot touch it. With AXe installed the owner uses the app from the window;
 // without it they use the Simulator window, and capture and write here.
 constructor(service,record){Object.assign(this,{service,record,interactive:false,interval:450,screen:null})}
 axe(...args){return run('axe',[...args,'--udid',this.record.target.device],{timeout:15000})}
 // Touches travel in points; the screen is captured in pixels.
 async touch(){
  try{const s=JSON.parse((await run('axe',['--output','json','displays','--udid',this.record.target.device],{timeout:15000})).toString('utf8')).data.result.activeScreen;this.screen=s.scale>0&&s.width>0&&s.height>0?{scale:s.scale,width:s.width,height:s.height}:null}catch{this.screen=null}
  this.interactive=!!this.screen;
 }
 static async devices(){
  const listed=JSON.parse((await run('xcrun',['simctl','list','devices','available','-j'])).toString('utf8')).devices||{};
  return Object.entries(listed).flatMap(([runtime,devices])=>devices.map(d=>({id:d.udid,name:d.name,state:d.state==='Booted'?'running':'stopped',detail:runtime.split('.').pop().replace(/^iOS-/,'iOS ').replaceAll('-','.')})));
 }
 static async apps(device){
  const raw=await run('xcrun',['simctl','listapps',device]),parsed=JSON.parse((await run('plutil',['-convert','json','-o','-','-'],{input:raw})).toString('utf8'));
  return Object.values(parsed).filter(a=>a.ApplicationType==='User').map(a=>({id:a.CFBundleIdentifier,name:a.CFBundleDisplayName||a.CFBundleName||a.CFBundleIdentifier}));
 }
 async open(){
  const {device,app,url}=this.record.target;check(/^[0-9A-Fa-f-]{36}$/.test(device||''),t('Elige un simulador.'));
  await run('xcrun',['simctl','boot',device]).catch(error=>{if(error.missing||!/current state: Booted/i.test(error.message))throw error});
  await run('xcrun',['simctl','bootstatus',device,'-b'],{timeout:240000});
  await run('open',['-a','Simulator','--args','-CurrentDeviceUDID',device]).catch(()=>{});
  if(app){check(/^[A-Za-z0-9][A-Za-z0-9.-]{0,154}$/.test(app),t('Identificador de aplicación no válido.'));await run('xcrun',['simctl','launch',device,app],{timeout:60000})}
  if(url)await this.act({action:'navigate',url});
  await this.touch();
 }
 async shot(file){await run('xcrun',['simctl','io',this.record.target.device,'screenshot','--type=jpeg',file]);return imageSize(readFileSync(file))}
 async label(){return this.record.target.app||this.record.target.name||'iOS'}
 async act(v){
  const a=v.action;
  if(a==='navigate'){check(/^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(v.url||''),t('Dirección no válida.'));await run('xcrun',['simctl','openurl',this.record.target.device,v.url]);return}
  check(this.interactive,t('En iOS se navega en la ventana del Simulador; aquí capturas y escribes.'));
  const {scale,width,height}=this.screen,px=value=>Math.max(1,Math.min(width-1,Math.round(value/scale))),py=value=>Math.max(1,Math.min(height-1,Math.round(value/scale)));
  const swipe=(x1,y1,x2,y2,seconds)=>this.axe('swipe','--start-x',x1,'--start-y',y1,'--end-x',x2,'--end-y',y2,'--duration',seconds);
  if(a==='tap')await this.axe('tap','-x',px(v.x),'-y',py(v.y));
  else if(a==='swipe')await swipe(px(v.x1),py(v.y1),px(v.x2),py(v.y2),Math.max(0.1,Math.min(2,(Number(v.ms)||250)/1000)));
  else if(a==='scroll')await swipe(px(v.x),py(v.y),px(v.x-v.dx),py(v.y-v.dy),0.3);
  else if(a==='text')await run('axe',['type','--stdin','--udid',this.record.target.device],{timeout:30000,input:typed(v.text,2000)});
  else if(a==='key'){check(IOS_KEYS[v.key],t('Tecla no admitida.'));await this.axe('key',IOS_KEYS[v.key])}
  // iOS has no back key: the gesture from the left edge does it.
  else if(a==='back')await swipe(1,Math.round(height/2),Math.round(width*0.7),Math.round(height/2),0.3);
  else throw Error(t('Acción no disponible en este destino.'));
 }
 async close(){}
}

const ANDROID_KEYS={Enter:66,Backspace:67,Delete:112,Tab:61,Escape:111,ArrowUp:19,ArrowDown:20,ArrowLeft:21,ArrowRight:22,Home:122,End:123};
class AndroidTarget{
 constructor(service,record){Object.assign(this,{service,record,interactive:true,interval:500})}
 static async online(){return (await run('adb',['devices'])).toString('utf8').split('\n').slice(1).map(line=>line.trim().split(/\s+/)).filter(([id,state])=>id&&state==='device').map(([id])=>id)}
 static async devices(){
  const running=[];
  for(const id of await AndroidTarget.online()){
   const name=id.startsWith('emulator-')?(await run('adb',['-s',id,'emu','avd','name']).catch(()=>Buffer.from(''))).toString('utf8').split('\n')[0].trim():'';
   running.push({id,name:name||id,state:'running',detail:id});
  }
  const avds=(await run('emulator',['-list-avds']).catch(()=>Buffer.from(''))).toString('utf8').split('\n').map(s=>s.trim()).filter(s=>/^[\w.-]+$/.test(s));
  return [...running,...avds.filter(name=>!running.some(d=>d.name===name)).map(name=>({id:'avd:'+name,name,state:'stopped',detail:'AVD'}))];
 }
 static async apps(device){return (await run('adb',['-s',device,'shell','pm','list','packages','-3'])).toString('utf8').split('\n').map(line=>line.trim().replace(/^package:/,'')).filter(Boolean).sort().map(id=>({id,name:id}))}
 shell(...args){return run('adb',['-s',this.serial,'shell',...args])}
 async open(){
  const {app,url,name}=this.record.target;let device=this.record.target.device;check(/^(?:avd:)?[\w.:-]{1,80}$/.test(device||''),t('Elige un emulador.'));
  // A draft is resumed days later: its emulator is started again when it no longer runs.
  if(!device.startsWith('avd:')&&/^[\w.-]+$/.test(name||'')&&!(await AndroidTarget.online()).includes(device))device='avd:'+name;
  if(device.startsWith('avd:')){
   const before=new Set(await AndroidTarget.online());
   spawn(tool('emulator'),['-avd',device.slice(4)],{detached:true,stdio:'ignore'}).on('error',()=>{}).unref();
   for(const end=Date.now()+150000;!this.serial&&Date.now()<end;await sleep(1500))this.serial=(await AndroidTarget.online()).find(id=>!before.has(id));
   check(this.serial,t('El emulador no arrancó a tiempo.'));
  }else this.serial=device;
  let booted=false;
  for(const end=Date.now()+180000;!booted&&Date.now()<end;booted||await sleep(1500))booted=(await this.shell('getprop','sys.boot_completed').catch(()=>Buffer.from(''))).toString('utf8').trim()==='1';
  check(booted,t('El emulador no arrancó a tiempo.'));
  // A launched emulator gets a new serial; the session keeps the one that is running.
  this.record.target.device=this.serial;
  if(app){check(/^[A-Za-z][\w.]{0,200}$/.test(app),t('Identificador de aplicación no válido.'));const found=String(await this.shell('cmd','package','resolve-activity','--brief','-c','android.intent.category.LAUNCHER',app)).trim().split(/\s+/).pop()||'';check(/^[\w.]+\/[\w.$]+$/.test(found),t('Esa aplicación no está instalada en el emulador.'));await this.shell('am','start','-n',found)}
  if(url)await this.act({action:'navigate',url});
 }
 async shot(file){
  const png=await run('adb',['-s',this.serial,'exec-out','screencap','-p']),raw=file+'.png';
  writeFileSync(raw,png,{mode:0o600});
  try{await run('sips',['-s','format','jpeg','-s','formatOptions',80,raw,'--out',file])}finally{rmSync(raw,{force:true})}
  return imageSize(png);
 }
 async label(){return this.record.target.app||this.record.target.name||'Android'}
 async act(v){
  const a=v.action,n=value=>Math.round(value);
  if(a==='tap')await this.shell('input','tap',n(v.x),n(v.y));
  else if(a==='swipe')await this.shell('input','swipe',n(v.x1),n(v.y1),n(v.x2),n(v.y2),Math.max(80,Math.min(2000,n(v.ms||250))));
  else if(a==='scroll')await this.shell('input','swipe',n(v.x),n(v.y),n(v.x-v.dx),n(v.y-v.dy),200);
  // The device shell reads the text again, so it travels quoted, with spaces in the form input expects.
  else if(a==='text')await this.shell('input','text',"'"+typed(v.text,2000).replace(/'/g,"'\\''").replace(/ /g,'%s')+"'");
  else if(a==='key'){check(ANDROID_KEYS[v.key],t('Tecla no admitida.'));await this.shell('input','keyevent',ANDROID_KEYS[v.key])}
  else if(a==='back')await this.shell('input','keyevent',4);
  else if(a==='home')await this.shell('input','keyevent',3);
  else if(a==='navigate'){check(/^[a-z][a-z0-9+.-]*:\/\/[^\s'"]+$/i.test(v.url||''),t('Dirección no válida.'));await this.shell('am','start','-a','android.intent.action.VIEW','-d',"'"+v.url+"'")}
  else throw Error(t('Acción no disponible en este destino.'));
 }
 async close(){}
}
const TARGETS={web:WebTarget,ios:IOSTarget,android:AndroidTarget};

export class FeedbackSessions{
 constructor(service){
  this.service=service;this.live=new Map();this.opening=new Map();this.locks=new Map();
  // A session whose product is no longer shown keeps its notes as a draft.
  for(const record of service.all('feedback'))if(record.state==='open')service.put('feedback',{...record,state:'draft'});
 }
 directory(id){check(/^[0-9a-f-]{36}$/.test(id||''),t('La sesión de feedback no existe.'));return join(this.service.root,'feedback',id)}
 record(id){const record=this.service.get('feedback',id);check(record,t('La sesión de feedback no existe.'));return record}
 save(record){return this.service.put('feedback',{...record,updatedAt:stamp()})}
 describe(record){
  const dir=this.directory(record.id),s=this.live.get(record.id);
  return {...record,dir,interactive:!!s?.driver.interactive,items:record.items.map(item=>{const file=join(dir,'.thumbs',item.id+'.jpg');return {...item,thumb:existsSync(file)?'data:image/jpeg;base64,'+readFileSync(file).toString('base64'):''}})};
 }
 async targets(){
  const list=async Target=>{try{return {available:true,devices:await Target.devices()}}catch(error){return {available:false,devices:[],message:error.message}}};
  const [ios,android]=await Promise.all([list(IOSTarget),list(AndroidTarget)]);return {ios,android};
 }
 async apps(v){
  check(['ios','android'].includes(v.platform),t('Plataforma no disponible.'));check(/^[\w.:-]{1,80}$/.test(v.device||'')&&!String(v.device).startsWith('avd:'),t('Arranca el dispositivo para ver sus aplicaciones.'));
  return {apps:await TARGETS[v.platform].apps(v.device)};
 }
 target(v){
  check(PLATFORMS.includes(v.platform),t('Plataforma no disponible.'));
  if(v.platform==='web')return {url:clean(v.url,2000),viewport:VIEWPORTS[v.viewport]?v.viewport:'desktop'};
  return {device:clean(v.device,120),name:clean(v.deviceName,120),app:clean(v.app,200),url:clean(v.url,2000)};
 }
 async connect(record){
  const dir=this.directory(record.id);mkdirSync(join(dir,'.live'),{recursive:true,mode:0o700});mkdirSync(join(dir,'.thumbs'),{recursive:true,mode:0o700});
  const driver=new TARGETS[record.platform](this.service,record);await driver.open();
  const s={id:record.id,driver,dir,seq:0,frames:new Map(),frame:null,waiters:new Set(),wanted:stamp(),touched:stamp(),serial:Promise.resolve(),looping:false,closed:false};
  s.timer=setInterval(()=>{if(stamp()-s.touched>IDLE_SECONDS)this.disconnect(record.id,'draft').catch(()=>{})},30000);s.timer.unref();
  this.live.set(record.id,s);return s;
 }
 /** Changes to one session happen one after another, so a note being saved never undoes an edit made meanwhile. */
 lock(id,work){const job=(this.locks.get(id)||Promise.resolve()).then(work),tail=job.catch(()=>{});this.locks.set(id,tail);tail.then(()=>{if(this.locks.get(id)===tail)this.locks.delete(id)});return job}
 admit(){check(this.live.size+[...this.opening.values()].filter(e=>!e.done).length<MAX_SESSIONS,t('Ya hay dos sesiones de feedback abiertas. Envía o cierra una.'))}
 // Starting a device can outlast one request: the product opens behind it and the window asks again until it is there.
 start(record,undo){
  const entry={done:false,error:null,cancelled:null};
  entry.job=(async()=>{
   try{
    const s=await this.connect(record);
    // The driver may have settled the target (an emulator's serial once it runs).
    this.save({...this.record(record.id),target:record.target});
    try{await this.frame(s,{since:0})}catch(error){await this.disconnect(record.id);throw error}
    if(entry.cancelled){this.opening.delete(record.id);entry.done=true;await this.close(entry.cancelled)}
   }catch(error){entry.error=error;try{undo()}catch{}const timer=setTimeout(()=>{if(this.opening.get(record.id)===entry)this.opening.delete(record.id)},300000);timer.unref()}
   finally{entry.done=true}
  })();
  this.opening.set(record.id,entry);
 }
 async settle(id){
  const entry=this.opening.get(id);
  if(entry){
   let timer;const waited=await Promise.race([entry.job.then(()=>true),new Promise(resolve=>{timer=setTimeout(resolve,openWait(),false)})]);clearTimeout(timer);
   if(!waited)return {session:this.describe(this.record(id)),opening:true};
   if(this.opening.get(id)===entry)this.opening.delete(id);if(entry.error)throw entry.error;
  }
  const s=this.session(id);return {session:this.describe(this.record(id)),frame:await this.frame(s,{since:0})};
 }
 async open(v){
  const projectId=clean(v.projectId,200);check(projectId,t('Elige el proyecto del feedback.'));this.admit();
  const record={id:randomUUID(),schemaVersion:1,projectId,projectName:clean(v.projectName,200)||projectId,platform:v.platform,target:this.target(v),requestId:clean(v.requestId,80)||null,mode:v.mode==='live'?'live':'rounds',implementer:clean(v.implementer,40)||null,profile:clean(v.profile,80)||null,round:0,rounds:[],state:'open',items:[],counter:0,createdAt:stamp()};
  this.save(record);this.start(record,()=>{this.service.remove('feedback',record.id);rmSync(this.directory(record.id),{recursive:true,force:true})});
  return this.settle(record.id);
 }
 async resume(v){
  const record=this.record(v.id);check(['draft','ready'].includes(record.state),t('Esta sesión de feedback ya está abierta o enviada.'));
  check(!this.live.has(record.id)&&!this.opening.has(record.id),t('Esta sesión de feedback ya está abierta o enviada.'));this.admit();
  this.save({...record,state:'open'});this.start(record,()=>this.save({...this.record(record.id),state:record.state}));
  return this.settle(record.id);
 }
 session(id){const s=this.live.get(id);check(s&&!s.closed,t('El producto de esta sesión ya no está abierto. Reanúdala para seguir.'));s.touched=stamp();return s}
 // One capture at a time; an unchanged screen keeps its number, so the window does not redraw it.
 capture(s){
  const job=s.serial.then(async()=>{
   const seq=s.seq+1,file=join(s.dir,'.live','frame-'+seq+'.jpg'),size=await s.driver.shot(file),data=readFileSync(file),digest=createHash('sha1').update(data).digest('hex');
   if(s.frame?.digest===digest){rmSync(file,{force:true});return s.frame}
   s.seq=seq;s.frame={seq,digest,data,...size,label:await s.driver.label().catch(()=>'')};s.frames.set(seq,{file,...size,label:s.frame.label});
   // The frame a note is being written about is kept until the note is saved or dropped.
   for(const [old,frame] of s.frames){if(s.frames.size<=KEPT_FRAMES)break;if(old===s.held)continue;s.frames.delete(old);rmSync(frame.file,{force:true})}
   for(const wake of [...s.waiters])wake();return s.frame;
  });
  s.serial=job.catch(()=>{});return job;
 }
 async loop(s){
  if(s.looping)return;s.looping=true;
  try{while(!s.closed&&stamp()-s.wanted<8){await this.capture(s).catch(error=>{s.error=error.message});await sleep(s.driver.interval)}}finally{s.looping=false}
 }
 async frame(s,v){
  s.wanted=stamp();const since=Number(v.since)||0;
  if(!s.frame)await this.capture(s);
  this.loop(s);
  if(!(s.frame.seq>since))await new Promise(resolve=>{const done=()=>{clearTimeout(timer);s.waiters.delete(done);resolve()};const timer=setTimeout(done,2500);s.waiters.add(done)});
  if(s.frame.seq<=since)return {id:s.id,seq:s.frame.seq,unchanged:true,error:s.error||null};
  s.error=null;return {id:s.id,seq:s.frame.seq,image:'data:image/jpeg;base64,'+s.frame.data.toString('base64'),width:s.frame.width,height:s.frame.height,label:s.frame.label};
 }
 async act(s,v){
  for(const key of ['x','y','x1','y1','x2','y2','dx','dy'])if(v[key]!==undefined){v[key]=Number(v[key]);check(Number.isFinite(v[key])&&Math.abs(v[key])<=20000,t('Punto inválido.'))}
  const job=s.serial.then(()=>s.driver.act(v));s.serial=job.catch(()=>{});await job;
  await sleep(120);return this.frame(s,{since:s.frame?.seq||0});
 }
 /** One note: what the owner wrote and the piece of the screen it is about, cut from the frame they were looking at. */
 async note(s,v){
  const record=this.record(s.id),note=clean(v.text,2000);check(note,t('Escribe el comentario.'));check(record.items.length<MAX_NOTES,t('Una sesión admite hasta {0} notas. Envíala y abre otra.',MAX_NOTES));
  const frame=v.seq===undefined?s.frames.get((await this.capture(s)).seq):s.frames.get(Number(v.seq));check(frame,t('Esa pantalla ya no está disponible. Vuelve a marcarla.'));
  const n=record.counter+1,shot='shot-'+pad(n)+'.jpg',crop='crop-'+pad(n)+'.png';let rect=null;
  if(v.rect){
   const x=Math.max(0,Math.round(Number(v.rect.x))),y=Math.max(0,Math.round(Number(v.rect.y)));
   rect={x,y,width:Math.min(Math.round(Number(v.rect.width)),frame.width-x),height:Math.min(Math.round(Number(v.rect.height)),frame.height-y)};
   check(Object.values(rect).every(Number.isFinite)&&rect.width>=8&&rect.height>=8,t('Selecciona un trozo de pantalla más grande.'));
  }
  copyFileSync(frame.file,join(s.dir,shot));chmodSync(join(s.dir,shot),0o600);
  await cropImage(join(s.dir,shot),join(s.dir,crop),rect);
  const item={id:randomUUID(),n,text:note,rect,screen:{width:frame.width,height:frame.height},label:frame.label,shot,crop,createdAt:stamp()};
  await thumbnail(join(s.dir,crop),join(s.dir,'.thumbs',item.id+'.jpg'));
  this.save({...record,counter:n,items:[...record.items,item]});s.held=null;
  return {session:this.describe(this.record(s.id)),item};
 }
 edit(v){
  const record=this.record(v.id);check(['open','draft','ready'].includes(record.state),t('Esta sesión de feedback ya se envió.'));
  const item=record.items.find(i=>i.id===v.itemId);check(item,t('Esa nota ya no existe.'));check(!item.round,t('Esa nota ya se envió a la fábrica.'));
  if(v.remove){const dir=this.directory(record.id);for(const file of [item.shot,item.crop,join('.thumbs',item.id+'.jpg')])rmSync(join(dir,file),{force:true});this.save({...record,items:record.items.filter(i=>i!==item)})}
  else{const note=clean(v.text,2000);check(note,t('Escribe el comentario.'));this.save({...record,items:record.items.map(i=>i===item?{...i,text:note}:i)})}
  return {session:this.describe(this.record(record.id))};
 }
 /** Writes the folder a job reads: feedback.json, a readable FEEDBACK.md and the images of the notes not sent yet. One call is one round. */
 finish(v){
  const record=this.record(v.id);check(['open','draft','ready'].includes(record.state),t('Esta sesión de feedback ya se envió.'));
  const fresh=record.items.filter(item=>!item.round),round=(record.round||0)+1;check(fresh.length,t('Añade al menos una nota antes de enviar.'));
  const dir=this.directory(record.id),summary=clean(v.summary,4000),where=record.platform==='web'?record.target.url:[record.target.name,record.target.app].filter(Boolean).join(' · ');
  const items=fresh.map(item=>({n:record.items.indexOf(item)+1,text:item.text,crop:item.crop,shot:item.shot,rect:item.rect,screen:item.screen,label:item.label}));
  const manifest={schemaVersion:1,id:record.id,round,projectId:record.projectId,platform:record.platform,target:where,summary,createdAt:new Date(record.createdAt*1000).toISOString(),items};
  writeFileSync(join(dir,'feedback.json'),JSON.stringify(manifest,null,1)+'\n',{mode:0o600});
  writeFileSync(join(dir,'FEEDBACK.md'),['# Feedback · '+record.projectName,'',record.platform+' · '+where,...(summary?['',summary]:[]),...items.flatMap(i=>['','## '+i.n+'. '+(i.label||record.platform),'','![]('+i.crop+')','',i.text,'','Screen: '+i.shot+(i.rect?' · region x='+i.rect.x+' y='+i.rect.y+' '+i.rect.width+'×'+i.rect.height+' of '+i.screen.width+'×'+i.screen.height:' (whole screen)')])].join('\n')+'\n',{mode:0o600});
  this.save({...record,state:'ready',summary,pending:{round,ids:fresh.map(item=>item.id),numbers:Object.fromEntries(fresh.map(item=>[item.id,record.items.indexOf(item)+1]))}});
  return {session:this.describe(this.record(record.id)),dir,notes:items.length,round};
 }
 /** The factory took a round: its notes are marked, and the session goes on while its product is open. */
 sent(v){
  const record=this.record(v.id),pending=record.pending;check(pending&&pending.round===Number(v.round),t('Esa ronda de feedback no está preparada.'));
  // The factory says which notes it took: a round sent twice is the one it already had, not what was added since.
  const taken=Array.isArray(v.taken)?v.taken.map(Number):null;
  const items=record.items.map((item,index)=>pending.ids.includes(item.id)&&(!taken||taken.includes(pending.numbers?.[item.id]??index+1))?{...item,round:pending.round}:item),jobId=clean(v.jobId,40)||null;
  this.save({...record,items,pending:null,round:pending.round,rounds:[...(record.rounds||[]),{round:pending.round,jobId}],jobId,state:this.live.has(record.id)?'open':items.some(item=>!item.round)?'draft':'sent'});
  return {session:this.describe(this.record(record.id))};
 }
 async disconnect(id,state){
  const s=this.live.get(id);
  if(s){s.closed=true;clearInterval(s.timer);for(const wake of [...s.waiters])wake();this.live.delete(id);await s.serial;await s.driver.close().catch(()=>{});rmSync(join(s.dir,'.live'),{recursive:true,force:true})}
  const record=this.service.get('feedback',id);if(record&&state&&!(state==='draft'&&record.state!=='open'))this.save({...record,state});
 }
 async close(v){
  const record=this.record(v.id),entry=this.opening.get(v.id);
  // A product that is still opening is closed as soon as it is there.
  if(entry&&!entry.done){entry.cancelled={...v};return {closed:true,state:'closing'}}
  if(v.sent){await this.disconnect(record.id,'sent');this.save({...this.record(record.id),jobId:clean(v.jobId,40)||null});return {closed:true,state:'sent'}}
  // A session whose every note reached the factory is done.
  if(record.rounds?.length&&!v.discard&&record.items.every(item=>item.round)){await this.disconnect(record.id,'sent');return {closed:true,state:'sent'}}
  // Closing with notes keeps them as a draft; discarding, or closing with none, removes the session.
  if(v.discard||!record.items.length){await this.disconnect(record.id);this.service.remove('feedback',record.id);rmSync(this.directory(record.id),{recursive:true,force:true});return {closed:true,state:'discarded'}}
  await this.disconnect(record.id,record.state==='ready'?'ready':'draft');return {closed:true,state:'draft'};
 }
 list(){return {sessions:this.service.all('feedback').filter(r=>['open','draft','ready'].includes(r.state)).slice(0,20).map(r=>({id:r.id,projectId:r.projectId,projectName:r.projectName,platform:r.platform,mode:r.mode||'rounds',target:r.target,state:r.state,notes:r.items.length,live:this.live.has(r.id)||this.opening.has(r.id),updatedAt:r.updatedAt}))}}
 async dispatch(method,v){
  if(method==='feedback.targets')return this.targets();
  if(method==='feedback.apps')return this.apps(v);
  if(method==='feedback.list')return this.list();
  if(method==='feedback.open')return this.open(v);
  if(method==='feedback.resume')return this.resume(v);
  if(method==='feedback.get')return {session:this.describe(this.record(v.id))};
  if(method==='feedback.wait')return this.settle(v.id);
  if(method==='feedback.edit')return this.lock(v.id,()=>this.edit(v));
  if(method==='feedback.finish')return this.lock(v.id,()=>this.finish(v));
  if(method==='feedback.sent')return this.lock(v.id,()=>this.sent(v));
  if(method==='feedback.close')return this.lock(v.id,()=>this.close(v));
  const s=this.session(v.id);
  // Asking for the screen means no note is being written; holding one keeps the frame it is about.
  if(method==='feedback.frame'){s.held=null;return this.frame(s,v)}
  if(method==='feedback.hold'){s.held=s.frames.has(Number(v.seq))?Number(v.seq):null;return {held:s.held}}
  if(method==='feedback.action')return this.act(s,v);
  if(method==='feedback.note')return this.lock(v.id,()=>this.note(s,v));
  throw Error(t('Operación de feedback desconocida.'));
 }
 async dispose(){for(const entry of this.opening.values())await entry.job;for(const id of [...this.live.keys()])await this.disconnect(id,'draft')}
}
