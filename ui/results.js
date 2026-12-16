'use strict';
// The results inbox: what the factory is working on, what waits for the owner's decision and what was decided.
// Accepting merges a result into its project on this Mac; nothing is published from here.
var results={jobs:[],projects:[]},resultsPending=new Map(),resultsSummaries=new Map(),resultsEvidence=new Map(),resultsLarge=new Set(),resultsOpen=new Set(),resultsBusy=new Set(),resultsLoaded=false,resultsAsked=0,resultsSeen=new Set(),resultsTab='waiting';
const RESULTS_ACTIVE=['queued','preparing','implementing','validating','blocked'];
const resultsDialog=document.createElement('dialog');resultsDialog.id='results-dialog';resultsDialog.dataset.slot='results';
resultsDialog.innerHTML=ht`<div class="dialog-heading"><h2>Resultados</h2><button type="button" id="results-close" class="icon-button" aria-label="Cerrar resultados" title="Cerrar resultados">${icon('close')}</button></div><div id="results-tabs" role="tablist"></div><p id="results-status" role="status" hidden></p><div id="results-body"></div><div id="results-projects" hidden></div>`;
document.body.append(resultsDialog);
const resultsButton=document.createElement('button');resultsButton.id='open-results';resultsButton.type='button';resultsButton.innerHTML=ht`${icon('complete')}<span>Resultados</span><span class="nav-count" id="results-count"></span>`;I18n.attribute(resultsButton,'title',()=>I18n.t('Resultados'));resultsButton.onclick=()=>openResults();$('#sidebar-tools').append(resultsButton);
$('#results-close').onclick=()=>resultsDialog.close();
function resultsRequest(method,job){
 if(!native)return;
 const requestId=crypto.randomUUID();resultsPending.set(requestId,method);if(method==='list')resultsAsked=Date.now();
 send('factory',{requestId,method,...(job?{job}:{})});
}
function openResults(){renderResults();resultsDialog.showModal();if(native)resultsRequest('list');else if(!preview)toast(I18n.t('Disponible en la aplicación de macOS.'))}
function resultsWaiting(){return results.jobs.filter(j=>j.state==='ready_for_review'&&!j.review)}
function resultState(job){
 if(job.review==='accepted')return I18n.t('Aceptado');
 if(job.review==='dismissed')return I18n.t('Descartado');
 return ({queued:I18n.t('En cola'),preparing:I18n.t('Preparando'),implementing:I18n.t('Trabajando'),validating:I18n.t('Comprobando'),blocked:I18n.t('Bloqueado'),ready_for_review:I18n.t('Listo para revisar'),failed:I18n.t('Falló'),cancelled:I18n.t('Cancelado')})[job.state]||job.state;
}
function resultMeta(job){return [results.projects.find(p=>p.id===job.project_id)?.name||job.project_id,harnessName(job.implementer==='claude-code'?'claude':job.implementer),new Date(job.updated_at).toLocaleString(I18n.locale,{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'})].join(' · ')}
// What the agent left beside its reply: a written report when it differs from the summary, and its screenshots.
// A report is written as light markdown: headings, lists, emphasis and code are shown as such, everything else as text.
function resultMarkdown(text){
 const inline=s=>esc(s).replace(/`([^`]+)`/g,'<code>$1</code>').replace(/\*\*([^*]+)\*\*/g,'<strong>$1</strong>');
 const out=[];let list=null,code=null,para=[];
 const flush=()=>{if(para.length){out.push('<p>'+para.join(' ')+'</p>');para=[]}if(list){out.push('<ul>'+list.join('')+'</ul>');list=null}};
 for(const line of text.split('\n')){
  if(/^\s*```/.test(line)){if(code){out.push('<pre>'+esc(code.join('\n'))+'</pre>');code=null}else{flush();code=[]}continue}
  if(code){code.push(line);continue}
  const heading=/^#{1,4}\s+(.*)$/.exec(line),item=/^\s*[-*]\s+(.*)$/.exec(line);
  if(heading){flush();out.push('<h5>'+inline(heading[1])+'</h5>')}
  else if(item){if(para.length){out.push('<p>'+para.join(' ')+'</p>');para=[]}(list=list||[]).push('<li>'+inline(item[1])+'</li>')}
  else if(!line.trim())flush();
  else{if(list)flush();para.push(inline(line))}
 }
 if(code)out.push('<pre>'+esc(code.join('\n'))+'</pre>');flush();return out.join('');
}
// One text per job: the report the agent wrote when there is one, otherwise its closing summary. Screenshots follow.
function resultBody(job){
 const summary=resultsSummaries.get(job.id),evidence=resultsEvidence.get(job.id),text=evidence?.report.trim()||summary;
 const shots=evidence?.images.length?ht`<div class="result-shots">${evidence.images.map(i=>ht`<button type="button" class="result-shot ${resultsLarge.has(job.id+'/'+i.name)?'large':''}" data-result-shot="${esc(job.id+'/'+i.name)}" title="Ampliar o reducir la captura"><img src="${esc(i.data)}" alt="${esc(i.name)}"></button>`).join('')}</div>`:'';
 return ht`<div class="result-summary">${text===undefined?ht`<p>${esc(I18n.t('Cargando el resumen…'))}</p>`:text?resultMarkdown(text):ht`<p>${esc(I18n.t('Este trabajo no dejó resumen.'))}</p>`}</div>`+shots;
}
function resultTone(job){return job.review?'done':job.state==='failed'?'failed':job.state==='ready_for_review'?'waiting':RESULTS_ACTIVE.includes(job.state)?'running':'done'}
function resultRow(job,decide){
 const busy=resultsBusy.has(job.id);
 return ht`<details class="result-row" data-result="${esc(job.id)}" data-tone="${resultTone(job)}" ${resultsOpen.has(job.id)?'open':''}><summary><span class="result-dot"></span><span class="result-title"><strong>${esc(job.title)}</strong><small>${esc(job.id)} · ${esc(resultMeta(job))}</small></span><span class="result-state">${esc(resultState(job))}</span></summary><div class="result-detail">${job.reason&&job.state!=='ready_for_review'?ht`<p class="result-reason">${esc(job.reason)}</p>`:''}${resultBody(job)}${decide?ht`<div class="result-decision"><p class="operation-meta">${job.changed?I18n.t('Aceptar une el resultado a la rama del proyecto en este Mac. No publica nada.'):I18n.t('Este trabajo no cambió el proyecto: el resultado es su informe.')}</p><div class="operations-actions"><button data-result-dismiss="${esc(job.id)}" ${busy?'disabled':''}>Descartar</button><button class="primary" data-result-accept="${esc(job.id)}" ${busy?'disabled':''}>${job.changed?I18n.t('Aceptar y fusionar'):I18n.t('Aceptar')}</button></div></div>`:''}</div></details>`;
}
function resultsEmpty(title,text){return ht`<div class="results-empty"><h3>${esc(title)}</h3><p>${esc(text)}</p></div>`}
function renderResults(){
 const waiting=resultsWaiting(),count=$('#results-count');count.textContent=waiting.length?String(waiting.length):'';
 I18n.attribute(resultsButton,'aria-label',()=>waiting.length?I18n.t('Resultados')+' · '+waiting.length:I18n.t('Resultados'));
 const body=$('#results-body');if(!resultsDialog.open&&resultsLoaded&&!body.innerHTML)return;
 // A job that waits for a decision opens once with its summary; after that the owner's folding is kept.
 for(const job of waiting)if(!resultsSeen.has(job.id)){resultsSeen.add(job.id);resultsOpen.add(job.id)}
 const running=results.jobs.filter(j=>RESULTS_ACTIVE.includes(j.state)),rest=results.jobs.filter(j=>!waiting.includes(j)&&!running.includes(j)).slice(0,15);
 const tabs=[['waiting',I18n.t('Por decidir'),waiting.length],['running',I18n.t('En marcha'),running.length],['history',I18n.t('Historial'),0],['projects',I18n.t('Proyectos'),0]];
 const bar=tabs.map(([id,label,count])=>ht`<button type="button" role="tab" data-results-tab="${id}" aria-selected="${resultsTab===id}">${esc(label)}${count?ht`<span class="nav-count">${count}</span>`:''}</button>`).join(''),tabBar=$('#results-tabs');
 if(tabBar.dataset.html!==bar){tabBar.dataset.html=bar;tabBar.innerHTML=bar;$$('[data-results-tab]').forEach(b=>b.onclick=()=>{resultsTab=b.dataset.resultsTab;renderResults()})}
 $('#results-projects').hidden=resultsTab!=='projects';body.hidden=resultsTab==='projects';
 const html=!resultsLoaded?resultsEmpty(I18n.t('Consultando la fábrica…'),'')
  :resultsTab==='waiting'?(waiting.map(j=>resultRow(j,true)).join('')||resultsEmpty(I18n.t('Nada por decidir'),I18n.t('Cuando un trabajo termine, su resultado aparecerá aquí para que lo aceptes o lo descartes.')))
  :resultsTab==='running'?(running.map(j=>resultRow(j,false)).join('')||resultsEmpty(I18n.t('Nada en marcha'),I18n.t('Los trabajos que delegues aparecerán aquí mientras se hacen.')))
  :(rest.map(j=>resultRow(j,false)).join('')||resultsEmpty(I18n.t('Aún no hay resultados'),I18n.t('Aquí quedan los trabajos terminados y lo que decidiste sobre cada uno.')));
 if(body.dataset.html===html)return;body.dataset.html=html;body.innerHTML=html;
 $$('[data-result]').forEach(d=>d.addEventListener('toggle',()=>{const id=d.dataset.result;if(d.open){resultsOpen.add(id);if(!resultsSummaries.has(id)){resultsRequest('summary',id);resultsRequest('evidence',id)}}else resultsOpen.delete(id)}));
 $$('[data-result-shot]').forEach(b=>b.onclick=()=>{const id=b.dataset.resultShot;resultsLarge.has(id)?resultsLarge.delete(id):resultsLarge.add(id);b.classList.toggle('large')});
 $$('[data-result-accept]').forEach(b=>b.onclick=()=>resultDecision('accept',b.dataset.resultAccept));$$('[data-result-dismiss]').forEach(b=>b.onclick=()=>resultDecision('dismiss',b.dataset.resultDismiss));
}
function resultDecision(method,job){resultsBusy.add(job);renderResults();resultsRequest(method,job)}
function resultsNotice(text,error){const status=$('#results-status');status.hidden=!text;status.className=error?'operations-error':'';I18n.bind(status,'textContent',()=>text||'')}
const oldReceiveResults=window.receiveNative;
window.receiveNative=message=>{
 oldReceiveResults(message);
 const {event,data}=message;if(event!=='factoryResult'||!resultsPending.has(data.requestId))return;
 resultsPending.delete(data.requestId);resultsBusy.delete(data.job);
 if(data.error&&data.method==='evidence')return;
 if(data.error){if(data.method!=='list'||resultsDialog.open)resultsNotice(data.error,true);if(data.method==='list'){resultsLoaded=true}renderResults();return}
 if(data.method==='list'){results={jobs:data.result.jobs||[],projects:data.result.projects||[]};resultsLoaded=true;if(!$('#results-status').classList.contains('results-outcome'))resultsNotice('')}
 else if(data.method==='summary')resultsSummaries.set(data.job,data.result.text.trim());
 else if(data.method==='evidence')resultsEvidence.set(data.job,{report:data.result.report||'',images:data.result.images||[]});
 else if(data.method==='accept'||data.method==='dismiss'){
  const merged=data.result.merged,branch=data.result.branch;
  resultsNotice(data.method==='dismiss'?I18n.t('Descartado. El trabajo queda en su rama por si lo necesitas.'):merged?I18n.t('Aceptado y fusionado en {0}.',branch):branch?I18n.t('Aceptado. {0} ya contenía este resultado.',branch):I18n.t('Aceptado.'));
  resultsRequest('list');
 }
 renderResults();
};
// While the window is open the list follows the factory closely; otherwise a slow look keeps the count current.
if(native)setInterval(()=>{if(!document.hidden&&Date.now()-resultsAsked>=(resultsDialog.open?5000:60000))resultsRequest('list')},5000);
if(native)setTimeout(()=>resultsRequest('list'),3000);
