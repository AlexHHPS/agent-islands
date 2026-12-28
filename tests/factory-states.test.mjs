import assert from 'node:assert/strict';
import {canTransition,assertTransition} from '../factory/server/states.mjs';
import {validateJobBody} from '../factory/server/validate.mjs';
import {isSafeArtifactPath,recipeCommand,collectReport} from '../factory/server/artifacts.mjs';
import {mkdtempSync,mkdirSync,writeFileSync,symlinkSync,readdirSync,existsSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

const valid=[['queued','preparing'],['queued','cancelled'],['preparing','implementing'],['implementing','validating'],['validating','ready_for_review'],['validating','failed'],['implementing','blocked'],['implementing','cancelled'],['blocked','cancelled']];
for(const [from,to] of valid)assert(canTransition(from,to),`${from} -> ${to} must be allowed`);
const invalid=[['queued','implementing'],['queued','ready_for_review'],['preparing','validating'],['implementing','ready_for_review'],['ready_for_review','queued'],['failed','preparing'],['cancelled','queued'],['blocked','implementing'],['validating','queued']];
for(const [from,to] of invalid)assert(!canTransition(from,to),`${from} -> ${to} must be rejected`);
const STATES=['queued','preparing','implementing','validating','ready_for_review','failed','cancelled','blocked'];
for(const terminal of ['ready_for_review','failed','cancelled'])assert(STATES.every(to=>!canTransition(terminal,to)),`${terminal} is terminal`);
assert.throws(()=>assertTransition('queued','validating'),{code:'invalid_transition'});

const projects=[{id:'factory-demo',harnesses:['claude-code','codex']}];
const context={projects,harnesses:{'claude-code':'available',codex:'missing',pi:'missing',vibe:'available',hermes:'missing'},hasPrincipal:id=>id==='owner'};
const body=(overrides={})=>({project_id:'factory-demo',title:'Add sum',prompt:'Add sum(a,b)',base_commit:null,execution:{implementer:'claude-code'},source:{channel:'local',source_message_id:'m1',principal:'owner'},idempotency_key:'k1',...overrides});
assert.equal(validateJobBody(body(),context).value.execution.implementer,'claude-code');
const rejects=[
 [body({project_id:'other'}),/not registered/],
 [body({execution:{implementer:'pi'}}),/does not allow/],
 [body({execution:{implementer:'codex'}}),/not available/],
 [body({execution:{implementer:'vibe'}}),/does not allow the vibe harness/],
 [body({execution:{implementer:'gpt'}}),/claude-code, codex, pi, vibe, hermes/],
 [body({execution:{implementer:'gpt'}}),/must be one of/],
 [body({base_commit:'--upload-pack=x'}),/commit hash/],
 [body({source:{channel:'local',source_message_id:'m1',principal:'stranger'}}),/principal/],
 [body({idempotency_key:''}),/idempotency_key/],
 [body({title:' '}),/title/],
 [[],/JSON object/],
];
const personal={...context,projects:[{id:'factory-demo',harnesses:['perplexity'],harnessProfiles:{perplexity:'perplexity'}}],
 harnesses:{perplexity:'available'},profiles:[{id:'perplexity',harness:'perplexity'}]};
assert.deepEqual(validateJobBody(body({execution:{implementer:'perplexity'}}),personal).value.execution,{implementer:'perplexity',profile:'perplexity'});
const wide={...context,projects:[{id:'factory-demo',harnesses:['vibe','hermes'],profile:'claude-work'}],profiles:[{id:'claude-work',harness:'claude-code'}]};
assert.deepEqual(validateJobBody(body({execution:{implementer:'vibe'}}),wide).value.execution,{implementer:'vibe',profile:null},'a default profile of another harness does not apply to vibe');
assert.match(validateJobBody(body({execution:{implementer:'hermes'}}),wide).error.message,/hermes harness is not available/);
assert.match(validateJobBody(body({execution:{implementer:'vibe',profile:'claude-work'}}),wide).error.message,/not available for vibe/);
for(const [input,message] of rejects)assert.match(validateJobBody(input,context).error.message,message);
assert.equal(validateJobBody(body({repo:'/etc',execution:{implementer:'claude-code',reviewer:'codex'}}),context).value.repo,undefined,'paths and extra fields never come from the body');

for(const path of ['checks/test.log','manifest.json','diff.patch'])assert(isSafeArtifactPath(path),path);
for(const path of ['../token','checks/../../token','/etc/passwd','a//b','..','a\\..\\b',''])assert(!isSafeArtifactPath(path),path);
assert.deepEqual(recipeCommand('node --test'),[process.execPath,['--test']],'node recipes use the bundled runtime, not PATH');

// The report an agent leaves is moved out of the workspace: only plain files of known types are kept.
const scratch=mkdtempSync(join(tmpdir(),'freport-'));
try{
 const work=join(scratch,'work'),out=join(scratch,'out'),report=join(work,'.factory-report');
 assert.equal(collectReport(work,out),0);
 mkdirSync(join(report,'nested'),{recursive:true});
 writeFileSync(join(report,'REPORT.md'),'# Done\n');writeFileSync(join(report,'home screen.png'),'png');
 writeFileSync(join(report,'run.sh'),'echo');writeFileSync(join(report,'nested','deep.md'),'x');writeFileSync(join(scratch,'secret.md'),'s');
 symlinkSync(join(scratch,'secret.md'),join(report,'link.md'));
 assert.equal(collectReport(work,out),2);
 assert.deepEqual(readdirSync(join(out,'report')).sort(),['REPORT.md','home screen.png']);
 assert(!existsSync(report),'the report folder does not stay in the workspace');
}finally{rmSync(scratch,{recursive:true,force:true})}
console.log('PASS factory states: transition table, job body validation, artifact paths, recipe command and collected report');
