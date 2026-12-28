import {DatabaseSync} from 'node:sqlite';
import {chmodSync} from 'node:fs';

export const MIGRATIONS=[`
CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT NOT NULL,config TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE jobs(id INTEGER PRIMARY KEY AUTOINCREMENT,project_id TEXT NOT NULL REFERENCES projects(id),title TEXT NOT NULL,prompt TEXT NOT NULL,base_commit TEXT,implementer TEXT NOT NULL,state TEXT NOT NULL,reason TEXT,result_sha TEXT,attempt INTEGER NOT NULL DEFAULT 0,channel TEXT NOT NULL,source_message_id TEXT NOT NULL,principal TEXT NOT NULL REFERENCES principals(id),idempotency_key TEXT NOT NULL,cancel_requested INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(channel,source_message_id,idempotency_key));
CREATE TABLE attempts(id INTEGER PRIMARY KEY AUTOINCREMENT,job_id INTEGER NOT NULL REFERENCES jobs(id),number INTEGER NOT NULL,workspace TEXT NOT NULL,base_sha TEXT,result_sha TEXT,created_at TEXT NOT NULL,ended_at TEXT,UNIQUE(job_id,number));
CREATE TABLE steps(id INTEGER PRIMARY KEY AUTOINCREMENT,attempt_id INTEGER NOT NULL REFERENCES attempts(id),name TEXT NOT NULL,status TEXT NOT NULL,detail TEXT,started_at TEXT NOT NULL,ended_at TEXT);
CREATE TABLE sessions(id INTEGER PRIMARY KEY AUTOINCREMENT,attempt_id INTEGER NOT NULL REFERENCES attempts(id),session_id TEXT NOT NULL UNIQUE,harness TEXT NOT NULL,provider_session_id TEXT,last_seq INTEGER NOT NULL DEFAULT 0,state TEXT NOT NULL,created_at TEXT NOT NULL);
CREATE TABLE events(id INTEGER PRIMARY KEY AUTOINCREMENT,job_id INTEGER NOT NULL REFERENCES jobs(id),seq INTEGER NOT NULL,type TEXT NOT NULL,data TEXT NOT NULL,ts TEXT NOT NULL,UNIQUE(job_id,seq));
CREATE TABLE artifacts(id INTEGER PRIMARY KEY AUTOINCREMENT,attempt_id INTEGER NOT NULL REFERENCES attempts(id),path TEXT NOT NULL,sha256 TEXT NOT NULL,bytes INTEGER NOT NULL,UNIQUE(attempt_id,path));
CREATE TABLE resource_leases(name TEXT PRIMARY KEY,job_id INTEGER NOT NULL REFERENCES jobs(id),holder_pid INTEGER NOT NULL,acquired_at TEXT NOT NULL,heartbeat_at TEXT NOT NULL);
CREATE TABLE principals(id TEXT PRIMARY KEY,created_at TEXT NOT NULL);
CREATE TABLE identity_links(channel TEXT NOT NULL,external_id TEXT NOT NULL,principal_id TEXT NOT NULL REFERENCES principals(id),created_at TEXT NOT NULL,PRIMARY KEY(channel,external_id));
CREATE TABLE notification_outbox(id INTEGER PRIMARY KEY AUTOINCREMENT,job_id INTEGER NOT NULL REFERENCES jobs(id),state TEXT NOT NULL,channel TEXT NOT NULL,source_message_id TEXT NOT NULL,artifact_count INTEGER NOT NULL,created_at TEXT NOT NULL,acked_at TEXT);
`,'ALTER TABLE jobs ADD COLUMN profile TEXT;','ALTER TABLE jobs ADD COLUMN review TEXT;',`
ALTER TABLE jobs ADD COLUMN input_dir TEXT;
CREATE TABLE feedback_sessions(id TEXT PRIMARY KEY,project_id TEXT NOT NULL,platform TEXT NOT NULL,target TEXT NOT NULL,channel TEXT NOT NULL,source_message_id TEXT NOT NULL,principal TEXT NOT NULL REFERENCES principals(id),state TEXT NOT NULL,job_id INTEGER REFERENCES jobs(id),created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
`,`
ALTER TABLE jobs ADD COLUMN live INTEGER NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN live_closed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN after_job INTEGER REFERENCES jobs(id);
CREATE TABLE feedback_rounds(feedback_id TEXT NOT NULL,round INTEGER NOT NULL,job_id INTEGER NOT NULL REFERENCES jobs(id),mode TEXT NOT NULL,state TEXT NOT NULL,prompt TEXT NOT NULL,input_dir TEXT,notes TEXT NOT NULL,reply TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(feedback_id,round));
`];

export function openDatabase(file){
 const db=new DatabaseSync(file);
 db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
 chmodSync(file,0o600);
 const current=db.prepare('PRAGMA user_version').get().user_version;
 for(let version=current;version<MIGRATIONS.length;version++)transaction(db,()=>{db.exec(MIGRATIONS[version]);db.exec(`PRAGMA user_version=${version+1}`)});
 return db;
}

export function transaction(db,fn){
 db.exec('BEGIN IMMEDIATE');
 try{const value=fn();db.exec('COMMIT');return value}
 catch(error){db.exec('ROLLBACK');throw error}
}
