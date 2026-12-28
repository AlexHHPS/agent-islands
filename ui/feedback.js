'use strict';
// A feedback session: the owner uses the product (a web page, the iOS simulator or the Android emulator) inside this
// window, marks a piece of the screen and writes what to change, as many times as needed. Sending turns the notes
// and their images into one job of the local factory. Nothing leaves this Mac.
var feedback={session:null,frame:null,mode:'use',platform:'web',projects:[],targets:null,request:null,queued:null,composing:false,rect:null,sending:false},feedbackPending=new Map(),feedbackLoop=0,feedbackOpening=0,feedbackDrag=null,feedbackActions=Promise.resolve(),feedbackWheel=null;
const feedbackDialog=document.createElement('dialog');feedbackDialog.id='feedback-dialog';feedbackDialog.dataset.slot='feedback';
feedbackDialog.innerHTML=ht`<div class="dialog-heading"><h2>Sesión de feedback</h2><span id="feedback-where"></span><button type="button" id="feedback-close" class="icon-button" aria-label="Cerrar la sesión de feedback" title="Cerrar la sesión de feedback">${icon('close')}</button></div><p id="feedback-status" role="status" hidden></p>
<div id="feedback-setup"><form id="feedback-form"><p class="fb-lead">Abre tu producto, marca un trozo de pantalla y escribe qué cambiarías. Al enviar, la fábrica hace los cambios.</p>
<label for="feedback-project">Proyecto</label><select id="feedback-project" required></select>
<div id="feedback-platforms" class="fb-segment" role="group" aria-label="Dónde lo vas a probar"><button type="button" data-feedback-platform="web" aria-pressed="true">${icon('globe')}<span>Web</span></button><button type="button" data-feedback-platform="ios" aria-pressed="false">${icon('mobile')}<span>iOS</span></button><button type="button" data-feedback-platform="android" aria-pressed="false">${icon('tablet')}<span>Android</span></button></div>
<div id="feedback-web-fields"><label for="feedback-url">Dirección web</label><input id="feedback-url" type="url" placeholder="http://localhost:3000" autocomplete="off" spellcheck="false"><label class="check-line"><input id="feedback-mobile" type="checkbox">Verla con tamaño de móvil</label></div>
<div id="feedback-device-fields" hidden><label for="feedback-device">Dispositivo</label><select id="feedback-device"></select><label for="feedback-app">Aplicación instalada (opcional)</label><input id="feedback-app" list="feedback-apps" placeholder="com.ejemplo.app" autocomplete="off" spellcheck="false"><datalist id="feedback-apps"></datalist><p class="fb-hint" id="feedback-device-hint"></p></div>
<div class="operations-actions"><button class="primary" type="submit" id="feedback-start">Empezar sesión</button></div></form><div id="feedback-drafts"></div></div>
<div id="feedback-session" hidden><div class="fb-main"><div class="fb-toolbar" role="toolbar" aria-label="Herramientas de la sesión"><div class="fb-segment" id="feedback-modes" role="group" aria-label="Qué hace el ratón"><button type="button" data-feedback-mode="use" aria-pressed="true" title="Usar el producto · U">${icon('pointer')}<span>Usar</span></button><button type="button" data-feedback-mode="capture" aria-pressed="false" title="Marcar un trozo de pantalla · C">${icon('camera')}<span>Capturar</span></button></div>
<button type="button" id="feedback-whole" class="fb-tool">Anotar toda la pantalla</button><button type="button" id="feedback-back" class="icon-button" title="Atrás" aria-label="Atrás">${icon('back')}</button><form id="feedback-address-form"><label class="sr-only" for="feedback-address">Dirección de la página</label><input id="feedback-address" type="url" placeholder="https://…" autocomplete="off" spellcheck="false"></form></div>
<div id="feedback-stage"><img id="feedback-frame" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" alt="Producto en vivo" tabindex="0" draggable="false"><div id="feedback-selection" hidden></div>
<form id="feedback-note-form" hidden><label class="sr-only" for="feedback-note">Qué cambiarías en este trozo</label><textarea id="feedback-note" rows="3" maxlength="2000" placeholder="¿Qué cambiarías aquí?"></textarea><div class="fb-note-actions"><button type="button" id="feedback-note-cancel">Cancelar</button><button class="primary" type="submit">Añadir nota</button></div></form></div>
<p class="fb-hint" id="feedback-hint"></p></div>
<aside id="feedback-rail" aria-label="Notas de esta sesión"><h3><span>Notas</span><span class="nav-count" id="feedback-count"></span></h3><div id="feedback-notes"></div><label for="feedback-summary">Comentario general (opcional)</label><textarea id="feedback-summary" rows="2" maxlength="4000"></textarea><button type="button" class="primary" id="feedback-send" disabled>Enviar a la fábrica</button></aside></div>
<div id="feedback-sent" hidden><h3 id="feedback-sent-title"></h3><p id="feedback-sent-text"></p><div class="operations-actions"><button type="button" id="feedback-again">Otra sesión</button><button type="button" class="primary" id="feedback-results">Ver resultados</button></div></div>`;
document.body.append(feedbackDialog);
const feedbackButton=document.createElement('button');feedbackButton.id='open-feedback';feedbackButton.type='button';feedbackButton.innerHTML=ht`${icon('camera')}<span>Feedback</span>`;I18n.attribute(feedbackButton,'title',()=>I18n.t('Sesión de feedback'));feedbackButton.onclick=()=>openFeedback();$('#sidebar-tools').append(feedbackButton);
const feedbackWait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
// Both the QA service (the product and the notes) and the factory (the job) answer through the native side.
function feedbackCall(action,method,fields,timeout){
 const requestId=crypto.randomUUID();
 return new Promise((resolve,reject)=>{
  if(!native){reject(Error(I18n.t('Disponible en la aplicación de macOS.')));return}
  const timer=setTimeout(()=>{feedbackPending.delete(requestId);reject(Error(I18n.t('No hubo respuesta. Vuelve a intentarlo.')))},timeout);
  feedbackPending.set(requestId,{resolve,reject,timer});send(action,{requestId,method,...fields});
 });
}
const feedbackRPC=(method,params={},timeout=45000)=>feedbackCall('operations',method,{params},timeout);
const feedbackFactory=(method,fields={})=>feedbackCall('factory',method,fields,130000);
function feedbackStatus(text,error=false){const el=$('#feedback-status');el.hidden=!text;el.classList.toggle('operations-error',error);I18n.bind(el,'textContent',()=>text||'')}
function feedbackView(name){for(const id of ['setup','session','sent'])$('#feedback-'+id).hidden=id!==name;feedbackDialog.dataset.view=name}
function feedbackPlatformName(platform){return ({web:'Web',ios:'iOS',android:'Android'})[platform]||platform}
function feedbackRemembered(){try{return JSON.parse(localStorage.getItem('islands.feedbackTargets'))||{}}catch{return {}}}
function feedbackRemember(projectId,target){const all=feedbackRemembered();all[projectId]={...all[projectId],[target.platform]:target,last:target.platform};localStorage.setItem('islands.feedbackTargets',JSON.stringify(all))}

function feedbackDevices(){return feedback.targets?.[feedback.platform]?.devices||[]}
function feedbackRenderDevices(wanted){
 const devices=feedbackDevices(),select=$('#feedback-device'),info=feedback.targets?.[feedback.platform];
 const match=wanted&&devices.find(d=>d.id===wanted||d.name.toLowerCase()===String(wanted).toLowerCase());
 select.innerHTML=devices.map(d=>ht`<option value="${esc(d.id)}">${esc(d.name)} · ${esc(d.detail)}${d.state==='running'?' · '+esc(I18n.t('en marcha')):''}</option>`).join('');
 select.value=(match||devices.find(d=>d.state==='running')||devices[0])?.id||'';
 const hint=!feedback.targets?I18n.t('Buscando simuladores y emuladores…'):!info?.available?(feedback.platform==='ios'?I18n.t('No se encontró Xcode en este Mac.'):I18n.t('No se encontraron las herramientas de Android en este Mac.')):!devices.length?I18n.t('No hay dispositivos disponibles.'):feedback.platform==='ios'?I18n.t('Islands arranca el simulador y abre la aplicación. Navegas en la ventana del Simulador; aquí capturas y escribes.'):I18n.t('Islands arranca el emulador y abre la aplicación. La usas desde esta ventana.');
 I18n.bind($('#feedback-device-hint'),'textContent',()=>hint);feedbackLoadApps();
}
async function feedbackLoadApps(){
 const device=$('#feedback-device').value,platform=feedback.platform,list=$('#feedback-apps');list.innerHTML='';
 if(!device||feedbackDevices().find(d=>d.id===device)?.state!=='running')return;
 try{const result=await feedbackRPC('feedback.apps',{platform,device});if(platform===feedback.platform&&device===$('#feedback-device').value)list.innerHTML=(result.apps||[]).slice(0,200).map(a=>ht`<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('')}catch{}
}
function feedbackSetPlatform(platform,prefill={}){
 feedback.platform=platform;$$('[data-feedback-platform]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.feedbackPlatform===platform)));
 $('#feedback-web-fields').hidden=platform!=='web';$('#feedback-device-fields').hidden=platform==='web';$('#feedback-url').required=platform==='web';
 const saved=feedbackRemembered()[$('#feedback-project').value]?.[platform]||{},target={...saved,...prefill};
 if(platform==='web'){$('#feedback-url').value=target.url||'';$('#feedback-mobile').checked=target.viewport==='mobile'}
 else{$('#feedback-app').value=target.app||'';feedbackRenderDevices(target.device)}
}
function feedbackRenderDrafts(sessions){
 const drafts=(sessions||[]).filter(s=>!s.live);
 $('#feedback-drafts').innerHTML=drafts.length?ht`<h3>Sesiones sin enviar</h3>`+drafts.map(s=>ht`<div class="fb-draft"><span><strong>${esc(s.projectName)}</strong><small>${esc(feedbackPlatformName(s.platform))} · ${esc(I18n.count('{0} notas',s.notes))}</small></span><button type="button" data-feedback-discard="${esc(s.id)}">Descartar</button><button type="button" data-feedback-resume="${esc(s.id)}">Continuar</button></div>`).join(''):'';
 $$('[data-feedback-resume]').forEach(b=>b.onclick=()=>feedbackBegin('feedback.resume',{id:b.dataset.feedbackResume}));
 $$('[data-feedback-discard]').forEach(b=>b.onclick=async()=>{try{await feedbackRPC('feedback.close',{id:b.dataset.feedbackDiscard,discard:true});feedbackRenderDrafts((await feedbackRPC('feedback.list')).sessions)}catch(e){feedbackStatus(e.message,true)}});
}
// The setup shows the factory's projects, the devices of this Mac and the sessions that were left unsent.
async function openFeedback(prefill){
 if(feedback.session&&!prefill){if(!feedbackDialog.open)feedbackDialog.showModal();feedbackView('session');feedbackStartLive();return}
 feedback.request=prefill?.requestId||null;feedback.requestUrl=prefill?.url||'';feedbackView('setup');feedbackStatus('');if(!feedbackDialog.open)feedbackDialog.showModal();
 if(!native){if(!preview)toast(I18n.t('Disponible en la aplicación de macOS.'));return}
 $('#feedback-start').disabled=true;
 try{
  const [listed,targets,drafts]=await Promise.all([feedbackFactory('list'),feedbackRPC('feedback.targets'),feedbackRPC('feedback.list')]);
  feedback.projects=listed.projects||[];feedback.targets=targets;
  $('#feedback-project').innerHTML=options(feedback.projects,prefill?.projectId);
  if(!feedback.projects.length)feedbackStatus(I18n.t('Añade un proyecto a la fábrica en Resultados → Proyectos para enviar feedback.'),true);
  const saved=feedbackRemembered()[$('#feedback-project').value];
  feedbackSetPlatform(prefill?.platform||saved?.last||'web',prefill||{});feedbackRenderDrafts(drafts.sessions);
  $('#feedback-start').disabled=!feedback.projects.length;
  // A session someone asked for starts by itself when the request says where; otherwise the owner chooses.
  if(prefill&&(prefill.platform==='web'?prefill.url:$('#feedback-device').value))$('#feedback-form').requestSubmit();
 }catch(e){feedbackStatus(e.message,true)}
}
async function feedbackBegin(method,params){
 $('#feedback-start').disabled=true;feedbackStatus(params.platform==='web'||method==='feedback.resume'?I18n.t('Abriendo el producto…'):I18n.t('Arrancando el dispositivo y la aplicación. Puede tardar un minuto…'));
 // A device that takes long to start answers "opening": the window keeps asking. Leaving meanwhile closes what was opened.
 const turn=++feedbackOpening;
 try{
  let result=await feedbackRPC(method,params,130000);
  while(result.opening&&turn===feedbackOpening)result=await feedbackRPC('feedback.wait',{id:result.session.id},130000);
  if(turn!==feedbackOpening){feedbackRPC('feedback.close',{id:result.session.id}).catch(()=>{});return}
  feedback.session=result.session;feedback.frame=null;feedbackEnter(result.frame);
 }catch(e){if(turn===feedbackOpening)feedbackStatus(e.message,true)}finally{if(turn===feedbackOpening)$('#feedback-start').disabled=!feedback.projects.length}
}
$('#feedback-form').onsubmit=e=>{
 e.preventDefault();const project=feedback.projects.find(p=>p.id===$('#feedback-project').value);if(!project)return;
 const device=feedbackDevices().find(d=>d.id===$('#feedback-device').value);
 const target=feedback.platform==='web'?{platform:'web',url:$('#feedback-url').value.trim(),viewport:$('#feedback-mobile').checked?'mobile':'desktop'}:{platform:feedback.platform,device:device?.id||'',deviceName:device?.name||'',app:$('#feedback-app').value.trim(),...(feedback.request&&feedback.requestUrl?{url:feedback.requestUrl}:{})};
 if(feedback.platform!=='web'&&!device){feedbackStatus(I18n.t('Elige un dispositivo.'),true);return}
 feedbackRemember(project.id,target);
 feedbackBegin('feedback.open',{...target,projectId:project.id,projectName:project.name,...(feedback.request?{requestId:feedback.request}:{})});
};
$$('[data-feedback-platform]').forEach(b=>b.onclick=()=>feedbackSetPlatform(b.dataset.feedbackPlatform));
$('#feedback-project').onchange=()=>feedbackSetPlatform(feedbackRemembered()[$('#feedback-project').value]?.last||feedback.platform);
$('#feedback-device').onchange=()=>feedbackLoadApps();

function feedbackEnter(frame){
 const s=feedback.session;feedbackView('session');feedbackStatus('');feedback.composing=false;feedback.rect=null;$('#feedback-note-form').hidden=true;$('#feedback-selection').hidden=true;$('#feedback-summary').value=s.summary||'';
 I18n.bind($('#feedback-where'),'textContent',()=>s.projectName+' · '+feedbackPlatformName(s.platform));
 $('#feedback-address-form').hidden=s.platform!=='web';$('#feedback-back').hidden=!s.interactive;$('#feedback-modes').hidden=!s.interactive;
 I18n.bind($('#feedback-hint'),'textContent',()=>s.interactive?I18n.t('Usa el producto con normalidad. Para dejar una nota mantén pulsado Control y arrastra sobre el trozo de pantalla; Control y un clic anota la pantalla entera.'):I18n.t('Navega en la ventana del Simulador. Aquí arrastra sobre el trozo de pantalla que quieras comentar.'));
 feedbackSetMode(s.interactive?'use':'capture');feedbackRenderNotes();if(frame)feedbackShow(frame);feedbackStartLive();
}
function feedbackSetMode(mode){feedback.mode=mode;feedbackDialog.dataset.mode=mode;$$('[data-feedback-mode]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.feedbackMode===mode)))}
function feedbackShow(frame){
 if(!frame||frame.unchanged||!frame.image)return;feedback.frame=frame;const img=$('#feedback-frame');img.src=frame.image;img.width=frame.width;img.height=frame.height;
 if(feedback.session?.platform==='web'&&document.activeElement!==$('#feedback-address'))$('#feedback-address').value=frame.label||'';
}
// The frame follows the product while the window is open; it holds still while a note is being written.
function feedbackStartLive(){const token=++feedbackLoop;if(native)feedbackLive(token)}
async function feedbackLive(token){
 while(token===feedbackLoop&&feedback.session&&feedbackDialog.open&&!$('#feedback-session').hidden){
  if(feedback.composing||document.hidden){await feedbackWait(250);continue}
  try{const frame=await feedbackRPC('feedback.frame',{id:feedback.session.id,since:feedback.frame?.seq||0});if(token!==feedbackLoop)return;if(!feedback.composing)feedbackShow(frame);if(frame.error)feedbackStatus(frame.error,true)}
  catch(e){if(token!==feedbackLoop)return;feedbackStatus(e.message,true);await feedbackWait(2000)}
 }
}
function feedbackAction(action,fields={}){
 if(!feedback.session?.interactive&&action!=='navigate')return;const id=feedback.session.id;
 feedbackActions=feedbackActions.then(async()=>{try{const frame=await feedbackRPC('feedback.action',{id,action,...fields});if(feedback.session?.id===id&&!feedback.composing)feedbackShow(frame)}catch(e){feedbackStatus(e.message,true)}});
}
function feedbackPoint(e){const box=$('#feedback-frame').getBoundingClientRect(),f=feedback.frame;return {x:Math.max(0,Math.min(f.width-1,(e.clientX-box.left)*f.width/box.width)),y:Math.max(0,Math.min(f.height-1,(e.clientY-box.top)*f.height/box.height))}}
// A rectangle in frame pixels, drawn over the image wherever the window has placed it.
function feedbackSelect(rect){
 const el=$('#feedback-selection');el.hidden=!rect;if(!rect)return;
 const box=$('#feedback-frame').getBoundingClientRect(),stage=$('#feedback-stage').getBoundingClientRect(),k=box.width/feedback.frame.width;
 Object.assign(el.style,{left:box.left-stage.left+$('#feedback-stage').scrollLeft+rect.x*k+'px',top:box.top-stage.top+$('#feedback-stage').scrollTop+rect.y*k+'px',width:rect.width*k+'px',height:rect.height*k+'px'});
}
function feedbackCompose(rect){
 if(!feedback.frame)return;feedback.composing=true;feedback.rect=rect;if(native&&feedback.session)feedbackRPC('feedback.hold',{id:feedback.session.id,seq:feedback.frame.seq}).catch(()=>{});
 const whole={x:0,y:0,width:feedback.frame.width,height:feedback.frame.height};feedbackSelect(rect||whole);
 const form=$('#feedback-note-form'),stage=$('#feedback-stage'),sel=$('#feedback-selection');form.hidden=false;
 const below=sel.offsetTop+sel.offsetHeight+8,top=rect&&below+form.offsetHeight<=stage.scrollTop+stage.clientHeight?below:Math.max(stage.scrollTop+8,Math.min(sel.offsetTop+8,stage.scrollTop+stage.clientHeight-form.offsetHeight-8));
 Object.assign(form.style,{top:top+'px',left:Math.max(8,Math.min(sel.offsetLeft,stage.clientWidth-form.offsetWidth-8))+'px'});$('#feedback-note').value='';$('#feedback-note').focus();
}
function feedbackCancelNote(){feedback.composing=false;feedback.rect=null;$('#feedback-note-form').hidden=true;feedbackSelect(null);$('#feedback-frame').focus()}
$('#feedback-note-cancel').onclick=feedbackCancelNote;
$('#feedback-note').onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();$('#feedback-note-form').requestSubmit()}else if(e.key==='Escape'){e.preventDefault();e.stopPropagation();feedbackCancelNote()}};
$('#feedback-note-form').onsubmit=async e=>{
 e.preventDefault();const text=$('#feedback-note').value.trim();if(!text||!feedback.session||feedback.saving)return;const submit=e.target.querySelector('button.primary');submit.disabled=true;feedback.saving=true;
 try{const result=await feedbackRPC('feedback.note',{id:feedback.session.id,seq:feedback.frame.seq,text,...(feedback.rect?{rect:feedback.rect}:{})});feedback.session=result.session;feedbackCancelNote();feedbackRenderNotes();if(feedback.session.interactive)feedbackSetMode('use');feedbackStatus('')}
 catch(error){feedbackStatus(error.message,true)}finally{submit.disabled=false;feedback.saving=false}
};
$('#feedback-whole').onclick=()=>feedbackCompose(null);
$$('[data-feedback-mode]').forEach(b=>b.onclick=()=>{feedbackSetMode(b.dataset.feedbackMode);$('#feedback-frame').focus()});
$('#feedback-back').onclick=()=>feedbackAction('back');
$('#feedback-address-form').onsubmit=e=>{e.preventDefault();const url=$('#feedback-address').value.trim();if(url)feedbackAction('navigate',{url});$('#feedback-frame').focus()};
// Control (or ⌥) held while pressing marks a piece of the screen; a plain press goes to the product.
$('#feedback-frame').oncontextmenu=e=>e.preventDefault();
$('#feedback-frame').onpointerdown=e=>{if((e.button!==0&&!(e.button===2&&e.ctrlKey))||!feedback.frame||feedback.composing)return;e.preventDefault();$('#feedback-frame').focus();$('#feedback-frame').setPointerCapture(e.pointerId);feedbackDrag={...feedbackPoint(e),cx:e.clientX,cy:e.clientY,at:Date.now(),moved:false,held:e.altKey||e.ctrlKey,capture:feedback.mode==='capture'||e.altKey||e.ctrlKey||!feedback.session.interactive}};
$('#feedback-frame').onpointermove=e=>{
 if(!feedbackDrag)return;if(Math.hypot(e.clientX-feedbackDrag.cx,e.clientY-feedbackDrag.cy)>6)feedbackDrag.moved=true;
 if(feedbackDrag.capture&&feedbackDrag.moved){const p=feedbackPoint(e);feedbackSelect({x:Math.min(p.x,feedbackDrag.x),y:Math.min(p.y,feedbackDrag.y),width:Math.abs(p.x-feedbackDrag.x),height:Math.abs(p.y-feedbackDrag.y)})}
};
$('#feedback-frame').onpointerup=e=>{
 const from=feedbackDrag;feedbackDrag=null;if(!from)return;const p=feedbackPoint(e);
 if(from.capture){
  const rect={x:Math.round(Math.min(p.x,from.x)),y:Math.round(Math.min(p.y,from.y)),width:Math.round(Math.abs(p.x-from.x)),height:Math.round(Math.abs(p.y-from.y))};
  if(from.moved&&rect.width>=8&&rect.height>=8)feedbackCompose(rect);else if(from.held&&!from.moved){feedbackSelect(null);feedbackCompose(null)}else{feedbackSelect(null);feedbackStatus(I18n.t('Arrastra para marcar el trozo de pantalla que quieres comentar.'))}
 }else if(from.moved)feedbackAction('swipe',{x1:from.x,y1:from.y,x2:p.x,y2:p.y,ms:Date.now()-from.at});
 else feedbackAction('tap',p);
};
$('#feedback-frame').onpointercancel=()=>{feedbackDrag=null;if(!feedback.composing)feedbackSelect(null)};
// Wheel movement is gathered for a moment, so one gesture is one scroll on the product.
$('#feedback-frame').onwheel=e=>{
 if(!feedback.session?.interactive||feedback.composing||!feedback.frame)return;e.preventDefault();const p=feedbackPoint(e);
 if(feedbackWheel){feedbackWheel.dx+=e.deltaX;feedbackWheel.dy+=e.deltaY;return}
 feedbackWheel={...p,dx:e.deltaX,dy:e.deltaY};setTimeout(()=>{const w=feedbackWheel;feedbackWheel=null;const k=feedback.frame.height/$('#feedback-frame').getBoundingClientRect().height;feedbackAction('scroll',{x:w.x,y:w.y,dx:Math.max(-3000,Math.min(3000,w.dx*k)),dy:Math.max(-3000,Math.min(3000,w.dy*k))})},110);
};
$('#feedback-frame').onkeydown=e=>{
 if(feedback.composing||!feedback.session)return;
 if(!e.metaKey&&!e.ctrlKey&&!e.altKey&&feedback.mode==='capture'&&e.key.toLowerCase()==='u'&&feedback.session.interactive){e.preventDefault();feedbackSetMode('use');return}
 if(feedback.mode==='capture'||!feedback.session.interactive)return;
 if(e.key==='Escape')return;e.preventDefault();
 if(e.key.length===1&&!e.metaKey&&!e.ctrlKey&&!e.altKey)feedbackAction('text',{text:e.key});
 else{const key=(e.metaKey?'Meta+':'')+(e.ctrlKey?'Control+':'')+(e.altKey?'Alt+':'')+(e.shiftKey&&e.key.length>1?'Shift+':'')+e.key;if(/^(?:(?:Control|Meta|Alt|Shift)\+)*(?:Enter|Tab|Escape|Backspace|Delete|Arrow\w+|Home|End|PageUp|PageDown|[acvxz])$/.test(key))feedbackAction('key',{key})}
};
$('#feedback-frame').onpaste=e=>{e.preventDefault();if(feedback.mode==='use')feedbackAction('text',{text:e.clipboardData.getData('text/plain')})};
// While Control or ⌥ is held the pointer shows that pressing will capture.
const feedbackHold=e=>{const held=(e.ctrlKey||e.altKey)&&e.type!=='blur';if(held)feedbackDialog.dataset.hold='capture';else delete feedbackDialog.dataset.hold};
for(const type of ['keydown','keyup','blur'])window.addEventListener(type,feedbackHold,true);
$('#feedback-frame').addEventListener('pointermove',feedbackHold);
// C starts a capture from anywhere in the window except while typing into the product or a field.
feedbackDialog.addEventListener('keydown',e=>{
 if($('#feedback-session').hidden||e.metaKey||e.ctrlKey||e.altKey||feedback.composing)return;
 const typing=e.target.closest?.('input,textarea,select')||(e.target===$('#feedback-frame')&&feedback.mode==='use');
 if(!typing&&e.key.toLowerCase()==='c'){e.preventDefault();feedbackSetMode('capture');$('#feedback-frame').focus()}
});

function feedbackRenderNotes(){
 const items=feedback.session?.items||[];$('#feedback-count').textContent=items.length?String(items.length):'';
 $('#feedback-send').disabled=!items.length||feedback.sending;I18n.bind($('#feedback-send'),'textContent',()=>feedback.sending?I18n.t('Enviando…'):I18n.t('Enviar a la fábrica'));
 $('#feedback-notes').innerHTML=items.length?items.map((item,index)=>ht`<article class="fb-note" data-feedback-note="${esc(item.id)}"><div class="fb-note-head"><b>${index+1}</b><small>${esc(item.label||'')}</small><button type="button" class="icon-button quiet-action" data-feedback-remove="${esc(item.id)}" title="Quitar la nota" aria-label="Quitar la nota">${icon('trash')}</button></div>${item.thumb?'<img src="'+esc(item.thumb)+'" alt="">':''}<textarea rows="2" maxlength="2000" aria-label="Texto de la nota" data-feedback-text="${esc(item.id)}">${esc(item.text)}</textarea></article>`).join(''):ht`<p class="fb-empty">Aún no hay notas. Marca un trozo de pantalla y escribe qué cambiarías.</p>`;
 const change=async fields=>{try{feedback.session=(await feedbackRPC('feedback.edit',{id:feedback.session.id,...fields})).session;feedbackRenderNotes()}catch(e){feedbackStatus(e.message,true)}};
 $$('[data-feedback-remove]').forEach(b=>b.onclick=()=>change({itemId:b.dataset.feedbackRemove,remove:true}));
 $$('[data-feedback-text]').forEach(area=>area.onchange=()=>{const text=area.value.trim();if(text)change({itemId:area.dataset.feedbackText,text});else area.value=items.find(i=>i.id===area.dataset.feedbackText)?.text||''});
}
// Sending writes the session's folder, hands it to the factory as one job and closes the product.
$('#feedback-send').onclick=async()=>{
 const s=feedback.session;if(!s||feedback.sending)return;feedback.sending=true;feedbackRenderNotes();feedbackStatus('');
 try{
  const ready=await feedbackRPC('feedback.finish',{id:s.id,summary:$('#feedback-summary').value});
  const sent=await feedbackFactory('feedback',{project:s.projectId,dir:ready.dir,...(s.requestId?{session:s.requestId}:{})});
  await feedbackRPC('feedback.close',{id:s.id,sent:true,jobId:sent.job.id}).catch(()=>{});
  feedbackLoop++;feedback.session=null;feedback.frame=null;feedback.request=null;feedbackView('sent');
  I18n.bind($('#feedback-sent-title'),'textContent',()=>I18n.t('Enviado a la fábrica: {0}',sent.job.id));
  I18n.bind($('#feedback-sent-text'),'textContent',()=>I18n.count('{0} notas',ready.notes)+' · '+s.projectName+'. '+I18n.t('Cuando el trabajo termine lo verás en Resultados para aceptarlo o descartarlo.'));
  if(typeof resultsRequest==='function')resultsRequest('list');
 }catch(e){feedbackStatus(e.message,true)}finally{feedback.sending=false;feedbackRenderNotes()}
};
$('#feedback-again').onclick=()=>openFeedback();
$('#feedback-results').onclick=()=>{feedbackCloseWindow();if(typeof openResults==='function')openResults()};
// Closing keeps the notes as a draft. A session someone asked for and left empty is reported as closed.
async function feedbackLeave(){
 const s=feedback.session,request=feedback.request;feedbackLoop++;feedbackOpening++;feedback.session=null;feedback.frame=null;feedback.request=null;feedback.composing=false;
 if(!native)return;
 try{if(s){const closed=await feedbackRPC('feedback.close',{id:s.id});if(closed.state==='draft')toast(I18n.t('Las notas quedan guardadas. Vuelve a Feedback para continuar o enviarlas.'));else if(s.requestId)await feedbackFactory('feedbackClose',{session:s.requestId})}else if(request)await feedbackFactory('feedbackClose',{session:request})}catch{}
 const next=feedback.queued;feedback.queued=null;if(next)openFeedback(next);
}
// Leaving is done here and not on the dialog's close event, which can arrive after the window was opened again.
function feedbackCloseWindow(){feedbackDialog.close();feedbackLeave()}
$('#feedback-close').onclick=feedbackCloseWindow;
feedbackDialog.addEventListener('cancel',e=>{e.preventDefault();if(feedback.composing)feedbackCancelNote();else feedbackCloseWindow()});
// Someone the owner trusts (an assistant, through the factory) asked for a session: it opens ready to start.
function feedbackRequested(request){
 if(feedback.session){feedback.queued=request;toast(I18n.t('Te han pedido una sesión de feedback de {0}. Se abrirá al cerrar la actual.',request.projectName||request.projectId));return}
 openFeedback(request);toast(I18n.t('Te han pedido una sesión de feedback de {0}.',request.projectName||request.projectId));
}
const feedbackReceiveNative=window.receiveNative;
window.receiveNative=message=>{
 const {event,data}=message;
 if((event==='operationsResult'||event==='factoryResult')&&feedbackPending.has(data?.requestId)){const pending=feedbackPending.get(data.requestId);clearTimeout(pending.timer);feedbackPending.delete(data.requestId);data.error?pending.reject(Error(data.error)):pending.resolve(data.result||{});return}
 feedbackReceiveNative(message);
 if(event==='feedbackRequest')feedbackRequested(data);
};
if(preview&&!native&&query.get('screen')==='feedback'){
 const shot='data:image/svg+xml;base64,'+btoa('<svg xmlns="http://www.w3.org/2000/svg" width="390" height="844"><rect width="390" height="844" fill="#faf8f3"/><rect width="390" height="96" fill="#e9eee5"/><g font-family="Arial" fill="#29382b"><text x="24" y="62" font-size="24">Viaje a la costa</text><rect x="24" y="130" width="342" height="150" rx="20" fill="#e4ecdf"/><text x="44" y="176" font-size="20">Casa elegida</text><text x="44" y="210" font-size="15">4 noches, 6 personas</text><rect x="24" y="310" width="342" height="64" rx="16" fill="#42664e"/><text x="120" y="350" font-size="20" fill="white">Confirmar plan</text><text x="24" y="430" font-size="18">Gastos</text><rect x="24" y="450" width="342" height="110" rx="20" fill="#f0ece2"/></g></svg>');
 feedback.projects=[{id:'viajes',name:'Viajes'}];$('#feedback-project').innerHTML=options(feedback.projects);feedbackView('setup');feedbackSetPlatform(query.get('platform')||'web');feedbackDialog.showModal();
 if(query.get('state')!=='setup'){
  feedback.session={id:'preview',projectId:'viajes',projectName:'Viajes',platform:'ios',interactive:false,items:[{id:'a',text:'El botón debería decir «Reservar» y ser más alto',label:'com.ejemplo.viajes',thumb:''},{id:'b',text:'Falta el total por persona en los gastos',label:'com.ejemplo.viajes',thumb:''}]};
  feedbackEnter({seq:1,image:shot,width:390,height:844,label:'com.ejemplo.viajes'});
  if(query.get('state')==='note')$('#feedback-frame').addEventListener('load',()=>feedbackCompose({x:24,y:310,width:342,height:64}),{once:true});
 }
}
