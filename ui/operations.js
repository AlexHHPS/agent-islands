'use strict';
// The QA service's records, shared with the MCP clients: the browser panel and the checkpoints read them from here.
var operations={environments:[],recipes:[],runs:[],leases:[],auth:[],logins:[],installations:[],incidents:[]},operationsPending=new Map(),aiSettings={configured:false};
function availableProfiles(){return state.profiles || Object.keys(state.binaries).filter(h=>['codex','claude'].includes(h)).map(h=>({id:h,harness:h,name:h==='claude'?'Claude Code':'Codex',executable:state.binaries[h],configRoot:'',maxDelegates:4}))}
function operation(method,params={}){
 const requestId=crypto.randomUUID();operationsPending.set(requestId,{method,params});
 if(native)send('operations',{requestId,method,params});else{operationsPending.delete(requestId);if(!preview)toast(I18n.t('Disponible en la aplicación de macOS.'))}
 return requestId;
}
const oldReceiveOperations=window.receiveNative;
window.receiveNative=message=>{
 oldReceiveOperations(message);
 const {event,data}=message;
 if(event==='snapshot'){
  if(!window.checkpointsImported&&native&&typeof checkpointStore!=='undefined'){
   window.checkpointsImported=true;send('checkpoints',{records:Object.entries(checkpointStore).map(([key,entries])=>({key,entries}))});
  }
  }
 if(event==='checkpointsLoaded'){
  checkpointStore={...checkpointStore,...data.records};checkpointSignature='';renderCheckpoints();
 }
 if(event==='operationsResult'){
  if(data.requestId&&!operationsPending.has(data.requestId))return;
  const pending=operationsPending.get(data.requestId);operationsPending.delete(data.requestId);
  if(data.error){toast(data.error);return}
  if(data.method==='snapshot'){operations=data.result;renderCheckpointEvidence()}
  else if(data.method.startsWith('ai.')){
    aiSettings=data.result;
    if(data.method==='ai.save'&&aiPending){cancelPulse();renderSituation()}
  }
  else if(!['health','contract.get','profile.health','instructions.audit'].includes(data.method))operation('snapshot');
 }
};
function options(items,value){return items.map(p=>ht`<option value="${esc(p.id)}" ${p.id===value?'selected':''}>${esc(p.name)}</option>`).join('')}
function statusLabel(status){return ({queued:I18n.t('En cola'),running:I18n.t('Comprobando'),passed:I18n.t('Correcto'),failed:I18n.t('Fallo de producto'),blocked:I18n.t('Bloqueado'),skipped:I18n.t('Sin comprobaciones'),cancelled:I18n.t('Cancelado'),interrupted:I18n.t('Interrumpido'),stale:I18n.t('Versión desactualizada'),verified:I18n.t('Acceso comprobado'),saved:I18n.t('Acceso guardado'),complete:I18n.t('Preparado')})[status]||status}
function profileName(id){return availableProfiles().find(p=>p.id===id)?.name || id}
function renderCheckpointEvidence(){
 let region=$('#checkpoint-evidence');if(!region){region=document.createElement('div');region.id='checkpoint-evidence';$('#agent-checkpoints').append(region)}
 const a=state.agents.find(a=>a.id===selected);if(!a){region.hidden=true;return}
 const runs=operations.runs.filter(r=>r.profileId===(a.profileId || a.harness)&&r.projectId===a.projectId&&(a.threadId?r.threadId===a.threadId:r.agentId===a.id));
 region.hidden=!runs.length;if(!setMarkup(region,runs.slice(0,3).map(r=>ht`<span data-checkpoint-run="${esc(r.id)}">${esc(statusLabel(r.status))} · ${r.revisionVerified?I18n.t('Versión validada'):I18n.t('Versión sin verificar')} · ${esc(checkpointDate(r.startedAt))}</span>`).join('')))return;
}
const originalRenderCheckpoints=renderCheckpoints;
renderCheckpoints=function(){originalRenderCheckpoints();renderCheckpointEvidence()};
if(native)send('checkpoints',{records:Object.entries(checkpointStore).map(([key,entries])=>({key,entries}))});
