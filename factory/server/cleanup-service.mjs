import {Worker} from 'node:worker_threads';
import {freeBytes,lowWater} from './cleanup.mjs';

// Serialize independent workers. Hashes, Git, lsof and SQLite retries must
// never occupy the runner's event loop or its job lease.
export function startCleanup(home,log,apply=process.env.FACTORY_CLEANUP_ENABLED==='1'){
 let busy=false,stopped=false,lastLow=0;
 const pending=new Set();
 function next(){
  if(busy||stopped||!pending.size)return;
  const only=pending.values().next().value;
  pending.delete(only);
  try{
   const worker=new Worker(new URL('./cleanup-worker.mjs',import.meta.url),{workerData:{home,only,apply}});
   busy=true;
   worker.on('message',rows=>{for(const row of rows)log('cleanup '+(apply?'':'dry-run ')+JSON.stringify(row))});
   worker.on('error',error=>log('cleanup: '+error.message));
   worker.on('exit',()=>{busy=false;next()});
   worker.unref();
  }catch(error){log('cleanup: '+error.message)}
 }
 function request(id){
  if(!id)pending.clear();
  if(!pending.has(undefined))pending.add(id);
  setImmediate(next);
 }
 function pressure(){
  try{
   if(freeBytes(home)>=lowWater){lastLow=0;return}
   if(Date.now()-lastLow<300000)return;
   lastLow=Date.now();
   log('Warning: less than 20 GiB free; requesting early factory cleanup (retention unchanged)');
   request();
  }catch(error){log('cleanup: '+error.message)}
 }
 const hourly=setInterval(()=>request(),3600000),disk=setInterval(pressure,60000);
 request();pressure();
 return {request,stop(){stopped=true;clearInterval(hourly);clearInterval(disk)}};
}
