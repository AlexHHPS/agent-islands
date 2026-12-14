import {existsSync,readFileSync,writeFileSync,renameSync,mkdirSync} from 'node:fs';
import {dirname} from 'node:path';
import {randomBytes} from 'node:crypto';

/** The pinned night tasks, kept in one JSON file beside the factory state. */
export class NightQueue{
 constructor(file){this.file=file}
 read(){return existsSync(this.file)?JSON.parse(readFileSync(this.file,'utf8')).tasks??[]:[]}
 write(tasks){
  mkdirSync(dirname(this.file),{recursive:true,mode:0o700});
  writeFileSync(this.file+'.tmp',JSON.stringify({tasks},null,1)+'\n',{mode:0o600});
  renameSync(this.file+'.tmp',this.file);
 }
 pin({project_id,text,implementer=null,now=Date.now()}){
  const firstLine=text.trim().split('\n')[0];
  const task={id:randomBytes(4).toString('hex'),project_id,title:firstLine.length>120?firstLine.slice(0,117)+'...':firstLine,prompt:text.trim(),implementer,status:'pending',added_at:new Date(now).toISOString(),attempts:[]};
  this.write([...this.read(),task]);
  return task;
 }
 update(id,change){
  const tasks=this.read().map(t=>t.id===id?{...t,...change(t)}:t);
  this.write(tasks);
  return tasks.find(t=>t.id===id);
 }
 remove(id){const tasks=this.read(),kept=tasks.filter(t=>t.id!==id);this.write(kept);return kept.length<tasks.length}
}
