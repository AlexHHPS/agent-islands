export class BlockedError extends Error{}
export const untilConnected=(control,signal)=>signal?Promise.race([control.waitConnected(),new Promise((_,reject)=>{signal.throwIfAborted();signal.addEventListener('abort',()=>reject(signal.reason),{once:true})})]):control.waitConnected();
const UNKNOWN_SESSION='The agent session is no longer known to Agent Islands.';
const STOPPED_SESSION='The agent session stopped before finishing, so the job needs a decision before it continues.';

/** Resolves the data of the session's result event; survives control socket reconnects without losing events. */
export async function followSession({store,control,jobId,sessionId,signal,verify=false}){
 for(let check=verify;;check=true){
  signal?.throwIfAborted();
  if(store.sessionById(sessionId).state==='completed')return store.lastSessionResult(jobId);
  await untilConnected(control,signal);
  let live=true;
  if(check){
   const listed=(await control.request('session.list')).sessions?.find(s=>s.sessionId===sessionId);
   if(!listed)throw new BlockedError(UNKNOWN_SESSION);
   live=listed.state==='running';
  }
  const outcome=await streamUntilEnd({store,control,jobId,sessionId,signal,live});
  if(outcome.done)return outcome.data;
 }
}

/** Streams events after the stored seq. A session that is not running only has its replay left: no result in it means it stopped mid-turn. */
function streamUntilEnd({store,control,jobId,sessionId,signal,live}){
 return new Promise((resolve,reject)=>{
  let replayEnd=null;
  const finish=(fn,value)=>{control.off('session-event',onEvent);control.off('disconnected',onDisconnect);signal?.removeEventListener('abort',onAbort);fn(value)};
  const settleReplay=()=>{if(!live&&replayEnd!==null&&store.sessionById(sessionId).last_seq>=replayEnd)finish(reject,new BlockedError(STOPPED_SESSION))};
  const onAbort=()=>finish(reject,signal.reason);
  const onDisconnect=()=>finish(resolve,{done:false});
  const onEvent=event=>{
   if(event.sessionId!==sessionId)return;
   store.recordSessionEvent(jobId,sessionId,event);
   if(event.type==='result')finish(resolve,{done:true,data:event.data});
   else settleReplay();
  };
  control.on('session-event',onEvent);control.on('disconnected',onDisconnect);signal?.addEventListener('abort',onAbort,{once:true});
  control.request('session.subscribe',{sessionId,afterSeq:store.sessionById(sessionId).last_seq}).then(reply=>{replayEnd=reply.seq??0;settleReplay()},error=>{
   if(error.code==='disconnected')return;
   finish(reject,error.code==='not_found'?new BlockedError(UNKNOWN_SESSION):error);
  });
 });
}
