import {createConnection} from 'node:net';
import {createInterface} from 'node:readline';
import {EventEmitter} from 'node:events';
import {HARNESSES} from './config.mjs';

const HEALTH_REFRESH_MS=15000;
const missingHarnesses=()=>Object.fromEntries(HARNESSES.map(h=>[h,'missing']));

/** JSON-lines client for the Islands control socket; reconnects with backoff while the app is closed. */
export class ControlClient extends EventEmitter{
 constructor(path,{minDelay=250,maxDelay=5000,requestTimeout=30000}={}){
  super();Object.assign(this,{path,minDelay,maxDelay,requestTimeout});
  this.socket=null;this.connected=false;this.health=null;this.pending=new Map();this.nextId=0;this.delay=minDelay;this.stopped=false;
 }
 start(){this.connect();return this}
 stop(){this.stopped=true;clearTimeout(this.retry);this.socket?.destroy()}
 /** Enabled profiles as the app reports them: {id,name,harness}, harness in managed naming. */
 get profiles(){return this.connected&&Array.isArray(this.health?.profiles)?this.health.profiles:[]}
 get harnesses(){return this.connected&&this.health?.harnesses?{...missingHarnesses(),...this.health.harnesses}:missingHarnesses()}

 connect(){
  if(this.stopped)return;
  const socket=createConnection(this.path);this.socket=socket;
  socket.on('connect',async()=>{
   createInterface({input:socket}).on('line',line=>this.receive(line)).on('error',error=>this.emit('warning',`Control socket error: ${error.message}`));
   this.connected=true;this.delay=this.minDelay;
   try{this.health=await this.request('health');this.emit('connected')}
   catch(error){this.emit('warning',`Control health failed: ${error.message}`);socket.destroy();return}
   // Harness availability can change while the app runs (a CLI installed or signed out).
   this.refresh=setInterval(()=>this.request('health').then(health=>{this.health=health},error=>this.emit('warning',`Control health failed: ${error.message}`)),HEALTH_REFRESH_MS);
  });
  // Connection errors are followed by 'close', which schedules the reconnect.
  socket.on('error',()=>{});
  socket.on('close',()=>{
   clearInterval(this.refresh);
   const wasConnected=this.connected;this.connected=false;this.health=null;
   for(const p of this.pending.values())p.reject(Object.assign(Error('Control socket disconnected'),{code:'disconnected'}));
   this.pending.clear();
   if(wasConnected)this.emit('disconnected');
   if(!this.stopped){this.retry=setTimeout(()=>this.connect(),this.delay);this.delay=Math.min(this.delay*2,this.maxDelay)}
  });
 }

 receive(line){
  let message;
  try{message=JSON.parse(line)}catch{this.emit('warning','Control socket sent invalid JSON');return}
  if(message.event!==undefined){this.emit('session-event',message);return}
  const pending=this.pending.get(message.id);
  if(!pending)return;
  this.pending.delete(message.id);
  if(message.ok)pending.resolve(message.result??{});
  else pending.reject(Object.assign(Error(message.error?.message??String(message.error??'Control request failed')),{code:message.error?.code??'control_error'}));
 }

 request(op,params={},timeout=this.requestTimeout){
  if(!this.socket||this.socket.destroyed||!this.socket.writable)return Promise.reject(Object.assign(Error('Control socket is not connected'),{code:'disconnected'}));
  const id=String(++this.nextId);
  return new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>{this.pending.delete(id);reject(Object.assign(Error(`Control request ${op} timed out`),{code:'timeout'}))},timeout);
   this.pending.set(id,{resolve:value=>{clearTimeout(timer);resolve(value)},reject:error=>{clearTimeout(timer);reject(error)}});
   this.socket.write(JSON.stringify({id,op,protocol:1,...params})+'\n');
  });
 }
 waitConnected(){return this.connected&&this.health?Promise.resolve():new Promise(resolve=>this.once('connected',resolve))}
}
