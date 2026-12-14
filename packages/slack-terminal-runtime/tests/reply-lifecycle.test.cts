import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { makeRuntime, type FixtureCapture } from './fixtures/runtime.cjs';
import type { BoundTarget, Response, Session } from '../src/types.cjs';
function defined<T>(value: T | null | undefined, what: string): T { if (value === null || value === undefined) throw Error('Missing ' + what); return value; }
const session = (r: Response): Session => { if (r.ok && r.value && 'id' in r.value) return r.value; throw Error('Expected a session response'); };
const code = (r: Response): string | undefined => r.ok ? undefined : r.code;
const DAY = 86_400_000;
const context = () => ({ workspaceId:'T123456',workspaceName:'Fixture',channelId:'C123456',messageTs:'1710000000.000001',threadTs:'1710000000.000001',messages:[{ts:'1710000000.000001',author:'User',text:'Reply'}],completeness:'complete',note:'' });
const target = (): BoundTarget => ({provider:'slack',connectionId:'trusted-profile',workspaceId:'T123456',accountId:'U123456',conversationId:'C123456',threadId:'1710000000.000001',messageId:'1710000000.000001'});
test('replyIdentityAndExpiry: exact-target clicks reuse sessions, retries dedupe, removed receipts never resurrect', async () => {
 let now=1_000_000, resolves=0;
 const identity=target();
 const rt=await makeRuntime({now:()=>now,resolveCapture:async()=>{resolves++;return {target:identity,credentialRef:'credential'};}});
 try {
  fs.writeFileSync(rt.profile+'/user.txt','unchanged');
  const command=(requestId:string,extra:Record<string,unknown>={})=>({requestId,issuedAt:1_000_000,captureId:requestId,context:context(),...extra});
  const first=await rt.command('a','reply-start',command('r1'),'device');
  const second=await rt.command('a','reply-start',command('r2'),'device');
  assert.equal(first.ok,true);assert.equal(second.ok,true);assert.equal(session(first).id,session(second).id);
  rt.manager.disconnect('a');
  assert.deepEqual(await rt.command('b','reply-start',command('r1'),'device'),first);
  assert.equal(code(await rt.command('b','reply-start',command('r1',{context:{...context(),note:'changed'}}),'device')),'REQUEST_CONFLICT');
  assert.equal(resolves,2);
  const binding=defined(rt.manager.replyBinding(session(first).id),'reply binding');identity.accountId='different';
  assert.equal(binding.target.accountId,'U123456');assert.ok(Object.isFrozen(binding.target));
  now+=3_599_999;assert.deepEqual(await rt.manager.reapIdle(now),[]);
  now++;assert.equal((await rt.manager.reapIdle(now)).length,1);
  assert.equal(code(await rt.command('b','reply-start',command('r1'),'device')),'SESSION_EXPIRED');
  assert.equal(rt.processes.length,1);assert.equal(fs.readFileSync(rt.profile+'/user.txt','utf8'),'unchanged');
  now=1_000_000+DAY;assert.equal(code(await rt.command('b','reply-start',command('r1'),'device')),'SESSION_EXPIRED');
  now++;assert.equal(code(await rt.command('b','reply-start',command('r1'),'device')),'REQUEST_EXPIRED');
 } finally {await rt.cleanup();}
});
test('reply request validation, pending conflicts, principal isolation and fail-closed captures', async()=>{
 let now=DAY+1_000_000, resolve:((capture:FixtureCapture)=>void)|undefined;
 const rt=await makeRuntime({now:()=>now,resolveCapture:()=>new Promise<FixtureCapture>(r=>resolve=r)});
 try {
  const c={requestId:'r',issuedAt:now,captureId:'capture',context:context()};
  for(const missing of ['requestId','issuedAt','captureId']){const invalid:Record<string,unknown>={...c};delete invalid[missing];assert.equal(code(await rt.command('a','reply-start',invalid)),'INVALID_REQUEST');}
  assert.equal(code(await rt.command('a','reply-start',{...c,issuedAt:now+300_001})),'INVALID_REQUEST');
  assert.equal(code(await rt.command('a','reply-start',{...c,issuedAt:now-DAY-1})),'REQUEST_EXPIRED');
  const pending=rt.command('a','reply-start',c,'device');
  await new Promise(r=>setImmediate(r));
  assert.equal(code(await rt.command('b','reply-start',{...c,captureId:'changed'},'device')),'REQUEST_CONFLICT');
  const retry=rt.command('b','reply-start',{context:c.context,captureId:c.captureId,issuedAt:c.issuedAt,requestId:c.requestId},'device');
  defined(resolve,'capture resolver')({target:target(),credentialRef:'credential'});assert.deepEqual(await retry,await pending);
 } finally {await rt.cleanup();}
 const unavailable=await makeRuntime({resolveCapture:null});
 try {assert.equal(code(await unavailable.command('a','reply-start',{requestId:'r',issuedAt:0,captureId:'untrusted',context:context()})),'CAPTURE_EXPIRED');assert.equal(unavailable.processes.length,0);}
 finally{await unavailable.cleanup();}
});
test('receipt capacity is 4096 with explicit LIMIT, then expires after 24h without young eviction', async()=>{
 let now=DAY;
 const rt=await makeRuntime({now:()=>now,resolveCapture:async()=>{throw Object.assign(Error('Expired capture'),{code:'CAPTURE_EXPIRED'});}});
 try {
  const c={issuedAt:now,captureId:'expired',context:context()};
  for(let n=0;n<4096;n++)assert.equal(code(await rt.command('a','reply-start',{...c,requestId:String(n)})),'CAPTURE_EXPIRED');
  assert.equal(code(await rt.command('a','reply-start',{...c,requestId:'overflow'})),'LIMIT');
  assert.equal(code(await rt.command('a','reply-start',{...c,requestId:'0',context:{...context(),note:'conflict'}})),'REQUEST_CONFLICT');
  now+=DAY;assert.equal(code(await rt.command('a','reply-start',{...c,requestId:'overflow',issuedAt:now})),'LIMIT');
  now++;assert.equal(code(await rt.command('a','reply-start',{...c,requestId:'new',issuedAt:now})),'CAPTURE_EXPIRED');
 } finally {await rt.cleanup();}
});
test('only resolver target binds identity; mismatches and expired captures never spawn',async()=>{
 const rt=await makeRuntime({now:()=>1_000_000,resolveCapture:async({captureId})=>{
  if(captureId==='expired')throw Object.assign(Error('Expired capture'),{code:'CAPTURE_EXPIRED'});
  return {target:{...target(),conversationId:captureId==='mismatch'?'C999999':'C123456'},credentialRef:'credential'};
 }});
 try{
  const c={issuedAt:1_000_000,captureId:'mismatch',context:context()};
  assert.equal(code(await rt.command('a','reply-start',{...c,requestId:'mismatch'})),'TARGET_MISMATCH');
  assert.equal(code(await rt.command('a','reply-start',{...c,requestId:'expired',captureId:'expired'})),'CAPTURE_EXPIRED');
  assert.equal(rt.processes.length,0);
  const good={...c,issuedAt:1_300_000,captureId:'good',requestId:'r'};
  const first=await rt.command('a','reply-start',good,'principal-a');assert.equal(first.ok,true);
  const other=await rt.command('b','reply-start',good,'principal-b');assert.equal(other.ok,true);assert.notEqual(session(other).id,session(first).id);
 }finally{await rt.cleanup();}
});
test('internal reply creation uses its own bounded receipts rather than a second permanent lifecycle cap',async()=>{
 const rt=await makeRuntime({resolveCapture:async()=>({target:target(),credentialRef:'credential'})});
 try{
  for(let n=0;n<4096;n++)assert.equal(code(await rt.command('a','create',{requestId:'bad-'+n,cwd:'/not-a-real-directory',title:'invalid'})),'DIRECTORY');
  const reply=await rt.command('a','reply-start',{requestId:'reply',issuedAt:0,captureId:'capture',context:context()});
  assert.equal(reply.ok,true);
 }finally{await rt.cleanup();}
});
