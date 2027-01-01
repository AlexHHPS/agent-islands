import {join} from 'node:path';
import {loadConfig,readProjects,readPrincipals} from './config.mjs';
import {openDatabase} from './db.mjs';
import {FactoryStore} from './store.mjs';
import {ControlClient} from './control-client.mjs';
import {Runner} from './runner.mjs';
import {createApi} from './http.mjs';
import {startCleanup} from './cleanup-service.mjs';

const log=message=>console.error(`${new Date().toISOString()} ${message}`);
const config=loadConfig();
const projects=()=>readProjects(config.projectsFile);
const store=new FactoryStore(openDatabase(join(config.home,'factory.sqlite')));
store.syncProjects(projects());
const project=id=>{const p=projects().find(p=>p.id===id);if(!p)throw Error(`Project ${id} is no longer registered`);return p};
const control=new ControlClient(config.controlSocket);
control.on('warning',log).on('connected',()=>log('Connected to the Islands control socket')).on('disconnected',()=>log('Islands control socket disconnected'));
const runner=new Runner({store,control,config,project,log});
const server=createApi({store,runner,control,config,projects,principals:()=>readPrincipals(config.projectsFile)});
server.on('error',error=>{log(`HTTP server failed: ${error.message}`);process.exit(1)});
// Listening first makes a second instance exit on the port before it can touch active jobs.
server.listen(config.port,'127.0.0.1',()=>{
 log(`factory-control ${config.version} listening on 127.0.0.1:${server.address().port}`);
 control.start();
 runner.start();
 runner.cleanup=startCleanup(config.home,log);
});
const shutdown=()=>{runner.cleanup?.stop();runner.stop();control.stop();server.close(()=>process.exit(0))};
process.on('SIGTERM',shutdown).on('SIGINT',shutdown);
