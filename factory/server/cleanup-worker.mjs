import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {workerData,isMainThread,parentPort} from 'node:worker_threads';
import {FactoryStore} from './store.mjs';
import {readProjects} from './config.mjs';
import {sweep,retention,freeBytes,lowWater} from './cleanup.mjs';

// The standalone command is unconditionally read-only, even in an enabled
// service environment. Do not call loadConfig/openDatabase (chmod, WAL, DDL).
const home=isMainThread?(process.env.FACTORY_HOME??join(homedir(),'Library/Application Support/Agent Islands/factory')):workerData.home;
const apply=!isMainThread&&workerData.apply===true;
if(!home)throw Error('Empty factory home');
const db=new DatabaseSync(join(home,'factory.sqlite'),{readOnly:!apply});
try{
 db.exec(apply?'PRAGMA busy_timeout=1000':'PRAGMA query_only=ON');
 const free=freeBytes(home);
 const results=await sweep({home,store:new FactoryStore(db),projects:readProjects(join(home,'projects.json')),apply,hours:retention(process.env),only:workerData?.only});
 if(isMainThread){
  console.log('Simulación · '+new Date().toISOString()+' · '+(free/1024**3).toFixed(2)+' GiB libres'+(free<lowWater?' · AVISO: menos de 20 GiB':''));
  for(const r of results)console.log(r.job+(r.attempt?'/'+r.attempt:'')+' '+(r.state??'')+': '+r.reason+
   (r.pids?' · cerraría PID '+r.pids.join(','):'')+(r.files===undefined?'':' · '+r.files+(r.files===1?' archivo':' archivos')+(r.patches?' + '+r.patches+' parches binarios':'')+(r.dirty?' · cambios pendientes':' · limpio')));
  console.log(results.length+' entradas; retiraría '+results.filter(r=>r.reason==='retiraría').length+'. Sin cambios.');
 }else parentPort.postMessage(results.filter(r=>!['sin carpeta','sin intento'].includes(r.reason)));
}finally{db.close()}
