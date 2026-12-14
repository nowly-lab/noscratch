import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { webcrypto } from 'node:crypto';
import { z } from 'zod';
import { requireUntyped, runInNewContext, shape, type Callable } from './helpers/typed-loaders-a.cjs';
const settle=()=>new Promise(r=>setImmediate(r));
// Messages the offscreen document sends to the background; only the fields read here are checked.
const Message=z.object({type:z.string(),request:z.object({id:z.unknown().optional()}).optional(),ids:z.unknown().optional()});
const requestId=(m:z.infer<typeof Message>)=>shape(z.object({id:z.unknown().optional()}),m.request).id;
const Ids=z.array(z.unknown());
// The socket fake mirrors the members offscreen.ts uses on WebSocket.
interface FakeSocket{readyState:number;onclose?:()=>void;onmessage?:(event:{data:string})=>void;send(value:string):void;close():void}
function current(socket:FakeSocket|undefined):FakeSocket{if(!socket)throw Error('offscreen did not open a socket');return socket;}
function deliver(socket:FakeSocket|undefined,event:{data:string}){const handler=current(socket).onmessage;if(!handler)throw Error('socket has no message handler');handler(event);}
test('socket retired during mutation receipt write never forwards queued execution',async()=>{
 let socket:FakeSocket|undefined,releaseWrite=()=>{},writes=0,dispatches=0,cancels=0;
 const context={console,crypto:webcrypto,URL,setTimeout:()=>0,clearTimeout:()=>{},setInterval:()=>0,clearInterval:()=>{}};
 class Socket implements FakeSocket{static OPEN=1;readyState:number;declare onclose?:()=>void;declare onmessage?:(event:{data:string})=>void;constructor(){socket=this;this.readyState=1;}send(){}close(){this.readyState=3;this.onclose?.();}}
 const chrome={runtime:{id:'owned',getURL:(p:string)=>'chrome-extension://owned/'+p,onMessage:{addListener(){}},sendMessage:async(raw:unknown)=>{const m=shape(Message,raw);
  if(m.type==='offscreen:getUrl')return {url:'ws://127.0.0.1:50111/ws',secret:'a'.repeat(64),connectionId:'11111111-1111-4111-8111-111111111111',generation:'gen'};
  if(m.type==='receipt:read')return {ids:[]};
  if(m.type==='receipt:write'){if(++writes===1)await new Promise<void>(r=>releaseWrite=r);return {ok:true};}
  if(m.type==='bridge:execute'){dispatches++;return {id:requestId(m),result:{}};}if(m.type==='bridge:cancel'){cancels++;return {ok:true};}
 }}};
 function load(file:string):Record<string,unknown>{return runInNewContext(file,{...context,chrome,WebSocket:Socket,require:(id:string)=>id==='zod'?requireUntyped('zod'):load(path.join(path.dirname(file),'update.ts'))},{filename:file});}
 load(path.resolve(__dirname,'../../browser-extension/terminal/offscreen.ts'));await settle();
 deliver(socket,{data:JSON.stringify({id:'22222222-2222-4222-8222-222222222222',tool:'slack__send_message'})});await settle();assert.equal(writes,1);
 current(socket).close();assert.equal(cancels,1);releaseWrite();await settle();await settle();
 assert.equal(dispatches,0);assert.equal(writes,2,'known undispatched send clears receipt');
});
test('offscreen without storage dispatches a mutation and returns its result after durable admission',async()=>{
 let socket:FakeSocket|undefined,ids:unknown[]=[],dispatched=0;const sent:unknown[]=[];
 class Socket implements FakeSocket{static OPEN=1;readyState:number;declare onclose?:()=>void;declare onmessage?:(event:{data:string})=>void;constructor(){socket=this;this.readyState=1;}send(value:string){const message:unknown=JSON.parse(value);sent.push(message);}close(){this.readyState=3;}}
 const chrome={runtime:{id:'owned',getURL:(p:string)=>'chrome-extension://owned/'+p,onMessage:{addListener(){}},sendMessage:async(raw:unknown)=>{const m=shape(Message,raw);
  if(m.type==='offscreen:getUrl')return {url:'ws://127.0.0.1:50111/ws',secret:'a'.repeat(64),connectionId:'11111111-1111-4111-8111-111111111111',generation:'gen'};
  if(m.type==='receipt:read')return {ids};if(m.type==='receipt:write'){ids=shape(Ids,m.ids);return {ok:true};}
  if(m.type==='bridge:execute'){assert.equal(ids.length,1);dispatched++;return {id:requestId(m),result:{messageId:'fixture'}};}
 }}};
 function load(file:string):Record<string,unknown>{return runInNewContext(file,{console,crypto:webcrypto,URL,setTimeout:()=>0,clearTimeout:()=>{},chrome,WebSocket:Socket,require:(id:string)=>id==='zod'?requireUntyped('zod'):load(path.join(path.dirname(file),'update.ts'))},{filename:file});}
 load(path.resolve(__dirname,'../../browser-extension/terminal/offscreen.ts'));await settle();
 deliver(socket,{data:JSON.stringify({id:'22222222-2222-4222-8222-222222222222',tool:'slack__send_message'})});for(let i=0;i<6;i++)await settle();
 assert.equal(dispatched,1);assert.deepEqual(sent,[{id:'22222222-2222-4222-8222-222222222222',result:{messageId:'fixture'}}]);assert.equal(ids.length,0);
});
test('receipt admission failure responds immediately without dispatch and update fails closed',async()=>{
 let socket:FakeSocket|undefined,listener:Callable|undefined,dispatched=0;const sent:unknown[]=[];
 class Socket implements FakeSocket{static OPEN=1;readyState:number;declare onclose?:()=>void;declare onmessage?:(event:{data:string})=>void;constructor(){socket=this;this.readyState=1;}send(value:string){const message:unknown=JSON.parse(value);sent.push(message);}close(){this.readyState=3;}}
 const chrome={runtime:{id:'owned',getURL:(p:string)=>'chrome-extension://owned/'+p,onMessage:{addListener(fn:Callable){listener=fn;}},sendMessage:async(raw:unknown)=>{const m=shape(Message,raw);
  if(m.type==='offscreen:getUrl')return {url:'ws://127.0.0.1:50111/ws',secret:'a'.repeat(64),connectionId:'11111111-1111-4111-8111-111111111111',generation:'gen'};
  if(m.type==='receipt:read')throw Error('storage unavailable');
  if(m.type==='bridge:execute')dispatched++;
 }}};
 function load(file:string):Record<string,unknown>{return runInNewContext(file,{console,crypto:webcrypto,URL,setTimeout:()=>0,clearTimeout:()=>{},chrome,WebSocket:Socket,require:(id:string)=>id==='zod'?requireUntyped('zod'):load(path.join(path.dirname(file),'update.ts'))},{filename:file});}
 load(path.resolve(__dirname,'../../browser-extension/terminal/offscreen.ts'));await settle();
 deliver(socket,{data:JSON.stringify({id:'22222222-2222-4222-8222-222222222222',tool:'slack__send_message'})});for(let i=0;i<6;i++)await settle();
 assert.equal(dispatched,0);assert.deepEqual(sent,[{id:'22222222-2222-4222-8222-222222222222',error:'RECEIPT_STORAGE_UNAVAILABLE'}]);
 const onMessage=listener;if(!onMessage)throw Error('offscreen registered no message listener');
 const response=shape(z.object({safe:z.unknown().optional()}),await new Promise(resolve=>onMessage({type:'update:prepare-offscreen'},{id:'owned',url:'chrome-extension://owned/background.js'},resolve)));assert.equal(response.safe,false);
});
test('receipt cleanup failure after dispatch never reports known unsent',async()=>{
 let socket:FakeSocket|undefined,ids:unknown[]=[],writes=0;const sent:unknown[]=[];
 class Socket implements FakeSocket{static OPEN=1;readyState:number;declare onclose?:()=>void;declare onmessage?:(event:{data:string})=>void;constructor(){socket=this;this.readyState=1;}send(value:string){const message:unknown=JSON.parse(value);sent.push(message);}close(){this.readyState=3;}}
 const chrome={runtime:{id:'owned',getURL:(p:string)=>'chrome-extension://owned/'+p,onMessage:{addListener(){}},sendMessage:async(raw:unknown)=>{const m=shape(Message,raw);
  if(m.type==='offscreen:getUrl')return {url:'ws://127.0.0.1:50111/ws',secret:'a'.repeat(64),connectionId:'11111111-1111-4111-8111-111111111111',generation:'gen'};
  if(m.type==='receipt:read')return {ids};
  if(m.type==='receipt:write'){if(++writes===2)return {error:'RECEIPT_STORAGE_UNAVAILABLE'};ids=shape(Ids,m.ids);return {ok:true};}
  if(m.type==='bridge:execute')return {id:requestId(m),result:{messageId:'fixture'}};
 }}};
 function load(file:string):Record<string,unknown>{return runInNewContext(file,{console,crypto:webcrypto,URL,setTimeout:()=>0,clearTimeout:()=>{},chrome,WebSocket:Socket,require:(id:string)=>id==='zod'?requireUntyped('zod'):load(path.join(path.dirname(file),'update.ts'))},{filename:file});}
 load(path.resolve(__dirname,'../../browser-extension/terminal/offscreen.ts'));await settle();deliver(socket,{data:JSON.stringify({id:'22222222-2222-4222-8222-222222222222',tool:'slack__send_message'})});for(let i=0;i<8;i++)await settle();
 assert.deepEqual(sent,[{id:'22222222-2222-4222-8222-222222222222',result:{messageId:'fixture'}}]);assert.equal(ids.length,1);
});
