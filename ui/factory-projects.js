'use strict';
// The projects the factory can work on: the owner adds a repository of this Mac with its test command, or removes one.
var factoryDraft=null,factoryProjectBusy=false;
function factoryProjectRequest(method,fields){
 if(!native)return;
 const requestId=crypto.randomUUID();resultsPending.set(requestId,method);factoryProjectBusy=true;
 send('factory',{requestId,method,...fields});renderFactoryProjects();
}
function renderFactoryProjects(){
 const box=$('#results-projects'),busy=factoryProjectBusy?'disabled':'';
 const rows=results.projects.map(p=>ht`<li><span class="result-title"><strong>${esc(p.name)}</strong><small>${esc(p.id)}</small></span><button type="button" data-project-remove="${esc(p.id)}" ${busy}>Quitar</button></li>`).join('');
 const form=factoryDraft?ht`<form id="project-form"><p class="operation-meta" id="project-folder">${esc(factoryDraft.repo)}</p><label>Nombre<input id="project-name" maxlength="80" value="${esc(factoryDraft.name)}"></label><label>Comando de pruebas<input id="project-test" maxlength="400" required placeholder="npm test" value="${esc(factoryDraft.test)}"></label><div class="operations-actions"><button class="primary" ${busy}>Añadir</button><button type="button" id="project-cancel">Cancelar</button></div><p class="operation-meta">La fábrica trabaja en ramas aparte y ejecuta este comando para comprobar cada resultado.</p></form>`
  :ht`<button type="button" id="project-pick" ${busy}>Añadir proyecto…</button>`;
 const html=ht`<p class="operation-meta">Los repositorios de este Mac en los que la fábrica puede trabajar.</p>${rows?ht`<ul class="project-list">${rows}</ul>`:''}${form}`;
 if(box.dataset.html===html)return;box.dataset.html=html;box.innerHTML=html;
 $$('[data-project-remove]').forEach(b=>b.onclick=()=>factoryProjectRequest('removeProject',{project:b.dataset.projectRemove}));
 if(factoryDraft){
  $('#project-name').oninput=e=>{factoryDraft.name=e.target.value};$('#project-test').oninput=e=>{factoryDraft.test=e.target.value};
  $('#project-cancel').onclick=()=>{factoryDraft=null;renderFactoryProjects()};
  $('#project-form').onsubmit=e=>{e.preventDefault();factoryProjectRequest('addProject',{repo:factoryDraft.repo,name:factoryDraft.name.trim(),test:factoryDraft.test.trim()})};
 }else $('#project-pick').onclick=()=>factoryProjectRequest('pickFolder',{});
}
const oldReceiveFactoryProjects=window.receiveNative;
window.receiveNative=message=>{
 const mine=message.event==='factoryResult'&&['pickFolder','addProject','removeProject'].includes(message.data.method)&&resultsPending.has(message.data.requestId);
 oldReceiveFactoryProjects(message);
 if(message.event!=='factoryResult')return;
 if(mine){
  const {method,result,error}=message.data;factoryProjectBusy=false;
  if(!error){
   if(method==='pickFolder'){if(result.repo)factoryDraft={repo:result.repo,name:result.name,test:''}}
   else{if(method==='addProject')factoryDraft=null;resultsNotice(method==='addProject'?I18n.t('Proyecto añadido: {0}.',result.project.name):I18n.t('Proyecto quitado. Su carpeta y sus ramas siguen como estaban.'));resultsRequest('list')}
  }
 }
 renderFactoryProjects();
};
renderFactoryProjects();
