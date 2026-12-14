import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as owner from '../src/service-owner.cjs';
import {serve,type Service} from '../../../apps/local-server/src/main.cjs';
import type {Pty} from '../src/types.cjs';
// Only a ready admission carries an update identity.
const updateIdOf=(admission:owner.UpdateAdmission):string|undefined=>admission.status==='ready'?admission.updateId:undefined;
const pty=():Pty=>({write(){},resize(){},onData(){},onExit(){},kill(){}});
function fixture(t:TestContext){
 const profile=fs.mkdtempSync(path.join(os.tmpdir(),'slack-update-barrier-'));let service:Service|undefined,starts=0;
 t.after(async()=>{await service?.stop();fs.rmSync(profile,{recursive:true,force:true});});
 const launchAgent:owner.LaunchAgent={async remove(){},async start({startupGeneration}){starts++;service=await serve({profile,staticRoot:profile,defaultCwd:profile,spawnPty:pty,providerFactory:()=>null,startupGeneration});}};
 return {profile,launchAgent,starts:()=>starts,closed:()=>service?.closed};
}
test('persistent admission blocks old generation reconnect across owner lock release until cancellation',async t=>{
 const f=fixture(t);const first=await owner.ensureService({...f,explicitStart:true});
 const admitted=await owner.prepareServiceUpdate(f);assert.equal(admitted.status,'ready');
 await assert.rejects(owner.ensureService(f),{code:'UPDATE_PENDING'});
 await assert.rejects(owner.ensureService({...f,explicitStart:true}),{code:'UPDATE_PENDING'});
 assert.equal(f.starts(),1);
 const barrier=owner.readServiceUpdate(f);assert.equal(barrier?.updateId,admitted.updateId);assert.equal(barrier?.instanceId,first.instanceId);
 assert.equal(fs.statSync(path.join(f.profile,'service-update.json')).mode&0o777,0o600);
 const resumed=await owner.resumeServiceUpdate({...f,updateId:admitted.updateId});
 assert.notEqual(resumed.instanceId,first.instanceId);assert.equal(f.starts(),2);
 assert.equal(owner.readServiceUpdate(f),null);
});
test('resume preserves explicit STOPPED, wrong owner token and interrupted transaction fail closed',async t=>{
 const f=fixture(t);const admitted=await owner.prepareServiceUpdate(f);
 await assert.rejects(owner.resumeServiceUpdate(f),{code:'UPDATE_CHANGED'});
 await assert.rejects(owner.resumeServiceUpdate({...f,updateId:'foreign'}),{code:'UPDATE_CHANGED'});
 fs.writeFileSync(path.join(f.profile,'runtime-installing.json'),'{}',{mode:0o600});
 await assert.rejects(owner.cancelServiceUpdate({...f,updateId:updateIdOf(admitted)}),{code:'INSTALLATION_IN_PROGRESS'});
 assert.ok(owner.readServiceUpdate(f));fs.unlinkSync(path.join(f.profile,'runtime-installing.json'));
 fs.writeFileSync(path.join(f.profile,'service-stopped.json'),'existing',{mode:0o600});
 assert.equal((await owner.cancelServiceUpdate({...f,updateId:updateIdOf(admitted)})).status,'stopped');
 assert.equal(f.starts(),0);assert.equal(fs.readFileSync(path.join(f.profile,'service-stopped.json'),'utf8'),'existing');
});
test('pending marker rejects direct serve startup and malformed marker cannot be expired or ignored',async t=>{
 const f=fixture(t);await owner.prepareServiceUpdate(f);
 let direct:Service|undefined;t.after(()=>direct?.stop());
 await assert.rejects(async()=>{direct=await serve({profile:f.profile,staticRoot:f.profile,defaultCwd:f.profile,spawnPty:pty});},{code:'UPDATE_PENDING'});
 fs.writeFileSync(path.join(f.profile,'service-update.json'),'{}',{mode:0o600});
 await assert.rejects(owner.ensureService(f),{code:'SETTINGS_INVALID'});
 await assert.rejects(owner.resumeServiceUpdate(f),{code:'SETTINGS_INVALID'});assert.equal(f.starts(),0);
});

test('retired barrier retry returns same admission identity without repeating stop',async t=>{
 const f=fixture(t);const admitted=await owner.prepareServiceUpdate(f);
 const again=await owner.prepareServiceUpdate({...f,probeIdentity:async()=>{throw Error('must not resend');}});
 assert.deepEqual(again,admitted);
});

test('resume cannot cross an unconfirmed retirement or a changed installed artifact',async t=>{
 const f=fixture(t);const admitted=await owner.prepareServiceUpdate(f);
 fs.mkdirSync(path.join(f.profile,'service-running.lock'),{mode:0o700});
 await assert.rejects(owner.resumeServiceUpdate({...f,updateId:updateIdOf(admitted)}),{code:'UPDATE_PENDING'});
 fs.rmdirSync(path.join(f.profile,'service-running.lock'));
 fs.writeFileSync(path.join(f.profile,'service-install.json'),JSON.stringify({artifactId:'a'.repeat(64)}),{mode:0o600});
 await assert.rejects(owner.resumeServiceUpdate({...f,updateId:updateIdOf(admitted)}),{code:'UPDATE_CHANGED'});
 assert.ok(owner.readServiceUpdate(f));assert.equal(f.starts(),0);
});

test('lost acknowledgement retains barrier and retry recovers same identity after real retirement',async t=>{
 const f=fixture(t);await owner.ensureService({...f,explicitStart:true});
 await assert.rejects(owner.prepareServiceUpdate({...f,probeIdentity:async input=>{
   const result=await owner.probeIdentity(input);
   return input.command === 'service-prepare-update' ? null : result;
 }}),{code:'UNSUPPORTED'});
 const retained=owner.readServiceUpdate(f);assert.ok(retained);
 await f.closed();
 const retried=await owner.prepareServiceUpdate(f);assert.equal(updateIdOf(retried),retained.updateId);
 await assert.rejects(owner.ensureService(f),{code:'UPDATE_PENDING'});assert.equal(f.starts(),1);
});
