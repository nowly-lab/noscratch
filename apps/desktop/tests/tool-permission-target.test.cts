import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { z } from 'zod';
import { member, requireUntyped, runInNewContext, shape } from './helpers/typed-loaders-a.cjs';
function load(){const exports=runInNewContext(path.resolve(__dirname,'../../browser-extension/terminal/execute.ts'),{require:()=>requireUntyped('zod'),URL});return {captureExecutionTarget:member(exports,'captureExecutionTarget'),executeRequest:member(exports,'executeRequest')};}
const input={id:'11111111-1111-4111-8111-111111111111',type:'execute',provider:'slack',tool:'slack__send_message',tabId:7,arguments:{text:'fixed'},expiresAt:Date.now()+20000};
const Target=z.object({documentIds:z.array(z.unknown())});
test('approved exact document is retained and same-URL replacement cannot execute',async()=>{
 const api=load();const url='https://app.slack.com/client/team/channel',tabs={get:async()=>({url})};let calls=0,targets:unknown[]=[];
 const scripting={executeScript:async(value:{target:unknown})=>{calls++;targets.push(value.target);return [{frameId:0,documentId:calls===1?'original':'replacement',result:url}];}};
 const target=await api.captureExecutionTarget(input,scripting,tabs);
 await assert.rejects(Promise.resolve(api.executeRequest(input,scripting,tabs,()=>{},target)),/TARGET_MISMATCH/);
 assert.equal(calls,2);assert.deepEqual(Array.from(shape(Target,targets[1]).documentIds),['original']);
});
test('tab navigation or final permission revocation rejects before provider execution',async()=>{
 const api=load(),url='https://app.slack.com/client/team/channel';let calls=0;
 const scripting={executeScript:async()=>{calls++;return [{frameId:0,documentId:'original'}];}};
 await assert.rejects(Promise.resolve(api.executeRequest(input,scripting,{get:async()=>({url:url+'/changed'})},()=>{},{url,documentId:'original'})),/TARGET_MISMATCH/);assert.equal(calls,0);
 let checks=0;
 await assert.rejects(Promise.resolve(api.executeRequest(input,scripting,{get:async()=>({url})},()=>{if(++checks===2)throw Error('PERMISSION_CHANGED');},{url,documentId:'original'})),/PERMISSION_CHANGED/);assert.equal(calls,1);
});
