export class BlockedError extends Error{}
export const untilConnected=(control,signal)=>signal?Promise.race([control.waitConnected(),new Promise((_,reject)=>{signal.throwIfAborted();signal.addEventListener('abort',()=>reject(signal.reason),{once:true})})]):control.waitConnected();
const UNKNOWN_SESSION='The agent session is no longer known to Agent Islands.';

/** Resolves the data of the session's result event; survives control socket reconnects without losing events. */
export async function followSession({store,control,jobId,sessionId,signal,verify=false}){
 for(let check=verify;;check=true){
  signal?.throwIfAborted();
  if(store.sessionById(sessionId).state==='completed')return store.lastSessionResult(jobId);
  await untilConnected(control,signal);
  if(check&&!(await control.request('session.list')).sessions?.some(s=>s.sessionId===sessionId))throw new BlockedError(UNKNOWN_SESSION);
  const outcome=await streamUntilEnd({store,control,jobId,sessionId,signal});
  if(outcome.done)return outcome.data;
 }
}

function streamUntilEnd({store,control,jobId,sessionId,signal}){
 return new Promise((resolve,reject)=>{
  const finish=(fn,value)=>{control.off('session-event',onEvent);control.off('disconnected',onDisconnect);signal?.removeEventListener('abort',onAbort);fn(value)};
  const onAbort=()=>finish(reject,signal.reason);
  const onDisconnect=()=>finish(resolve,{done:false});
  const onEvent=event=>{
   if(event.sessionId!==sessionId)return;
   store.recordSessionEvent(jobId,sessionId,event);
   if(event.type==='result')finish(resolve,{done:true,data:event.data});
   else if(event.type==='exit')finish(reject,Error('The agent session exited before reporting a result.'));
  };
  control.on('session-event',onEvent);control.on('disconnected',onDisconnect);signal?.addEventListener('abort',onAbort,{once:true});
  control.request('session.subscribe',{sessionId,afterSeq:store.sessionById(sessionId).last_seq}).catch(error=>{
   if(error.code==='disconnected')return;
   finish(reject,['not_found','unknown_session'].includes(error.code)?new BlockedError(UNKNOWN_SESSION):error);
  });
 });
}
