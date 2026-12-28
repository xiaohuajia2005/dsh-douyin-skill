import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {dispatchAlerts,readAlertState} from '../watchdog-alerts.mjs';
function fixture(t) {
 const stateDir=fs.mkdtempSync(path.join(os.tmpdir(),'quiet-wd-'));
 t.after(()=>fs.rmSync(stateDir,{recursive:true,force:true}));
 fs.mkdirSync(path.join(stateDir,'watchdog'));
 fs.writeFileSync(path.join(stateDir,'watchdog','agent-alert-config.json'), JSON.stringify({quiet:true,minSeverity:'critical',maxPerHour:1,maxPerDay:3}));
 return async (minute,id='service_health',status='critical',ok=true)=>{
 const now=1800000000000+minute*60000;
 const report={day:'test', checks:[{id,status,evidence:['private-example']}]};
 let msg;
 const r=await dispatchAlerts({stateDir,now,report,send:async({message})=>{msg=message;return {ok}}});
 assert(!msg?.includes('private-example'));
 return {...r,state:readAlertState(stateDir)};
 };
}
test('288 local warning checks and recovery',async t=>{
 const run=fixture(t);
 for(let i=0;i<288;i++) {const r=await run(i*5,'outbound_delivery','warn');assert(!r.sent);assert.equal(r.active,1)}
 assert.equal((await run(1440,'outbound_delivery','ok')).resolved.length,1);
});
test('startup, stale sample, confirmation, dedup and recurrence',async t=>{
 const run=fixture(t);
 for(const i of [0,20]) assert(!(await run(i)).sent);
 assert((await run(25)).sent);
 assert(!(await run(90)).sent);
 await run(95,'service_health','ok');
 assert(!(await run(100)).sent);
 assert((await run(105)).sent);
});
test('busy backoff persists',async t=>{
 const run=fixture(t);
 for(const [i,expected] of [[0,'send-failed'],[5,'nothing-due'],[15,'send-failed'],[35,'nothing-due'],[45,'sent']])
 assert.equal((await run(i,'outbound_delivery','critical',i===45)).reason,expected);
});
test('rolling budget',async t=>{
 const run=fixture(t);
 for(const [i,expected] of [[0,'sent'],[5,'rate-limited'],[60,'sent'],[120,'sent'],[180,'rate-limited'],[1440,'sent']])
 assert.equal((await run(i,'test'+i)).reason,expected);
});
