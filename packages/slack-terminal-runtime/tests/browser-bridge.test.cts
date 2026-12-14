import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import WebSocket from 'ws';
import { z } from 'zod';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createBrowserBridge } from '../src/browser-bridge.cjs';
import { LEGACY_EXTENSION_ID, extensionIdForPath, unpackedExtensionPath } from '../src/extension-origins.cjs';
const secret='a'.repeat(64), credential='b'.repeat(64);
const CallResult=z.looseObject({isError:z.boolean().optional(),content:z.array(z.looseObject({type:z.string(),text:z.string()})).optional()});
const Dispatch=z.looseObject({id:z.string(),expiresAt:z.number().optional()});
const text=(value:z.infer<typeof CallResult>):string=>{const first=value.content?.[0];if(!first)throw Error('Missing tool result content');return first.text;};
const nextMessage=(ws:WebSocket):Promise<string>=>new Promise(resolve=>ws.once('message',data=>resolve(data.toString())));
const json=(source:string):unknown=>JSON.parse(source);
type CallBody={name:string;arguments:Record<string,unknown>};
async function setup(t:TestContext,extensionIds?:string[]|(()=>readonly string[])){
 const service=await createBrowserBridge({instanceId:'instance',generation:'generation',secret,dispatchTimeoutMs:100,...(extensionIds?{extensionIds}:{})});
 t.after(()=>service.close());
 const call=async(body:CallBody,token=secret)=>{const response=await fetch(service.origin+'/tools/call',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)});return {status:response.status,value:CallResult.parse(await response.json())};};
 const register=(connectionId:string)=>call({name:'product_register_connection',arguments:{connectionId,secret:credential,generation:'generation'}});
 const connect=async(connectionId:string,origin='chrome-extension://'+LEGACY_EXTENSION_ID)=>{const ws=new WebSocket(service.origin.replace('http:','ws:')+'/ws',['slack-terminal',credential,connectionId,'generation'],{origin});await once(ws,'open');t.after(()=>ws.terminate());return ws;};
 const read=(connectionId='profile',generation='generation')=>call({name:'slack__read_thread',arguments:{target:{provider:'slack'},__slackTerminal:{connectionId,tabId:7,generation}}});
 return {service,call,register,connect,read};
}
test('authenticated allowlist and unregistered/stale routing fail before dispatch',async t=>{
 const h=await setup(t);
 assert.equal((await h.call({name:'slack__read_thread',arguments:{}},'wrong')).status,401);
 assert.equal((await h.call({name:'browser__evaluate',arguments:{}})).value.isError,true);
 assert.match(text((await h.read()).value),/TARGET_MISMATCH/);
 await h.register('profile');
 assert.match(text((await h.read('profile','stale')).value),/TARGET_MISMATCH/);
 assert.match(text((await h.read()).value),/NOT_READY/);
});
test('canonical unpacked folder origin connects; other extension origins are refused',async t=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'noscratch-home-')),previous=process.env.HOME;process.env.HOME=home;
 t.after(()=>{if(previous===undefined)delete process.env.HOME;else process.env.HOME=previous;fs.rmSync(home,{recursive:true,force:true});});
 const h=await setup(t);await h.register('canonical');await h.register('foreign');
 await h.connect('canonical','chrome-extension://'+extensionIdForPath(unpackedExtensionPath(home)));
 await assert.rejects(h.connect('foreign','chrome-extension://'+'a'.repeat(32)),/401/);
});
test('same tab IDs route to exact profile and foreign socket cannot satisfy pending response',async t=>{
 const h=await setup(t);await h.register('a');await h.register('b');
 const a=await h.connect('a'),b=await h.connect('b');let foreign=0;a.on('message',()=>foreign++);
 const received=nextMessage(b);const pending=h.read('b');const bytes=await received;const m=Dispatch.parse(JSON.parse(bytes));
 a.send(JSON.stringify({id:m.id,result:'forged'}));
 b.send(JSON.stringify({id:m.id,result:{messages:['right']}}));
 assert.deepEqual((await pending).value.content,[{type:'text',text:'{"messages":["right"]}'}]);assert.equal(foreign,0);
});
test('replacement rejects pending and never replays a dispatched mutation',async t=>{
 const h=await setup(t);await h.register('profile');const a=await h.connect('profile');
 const received=nextMessage(a);const pending=h.call({name:'slack__send_message',arguments:{text:'fixture',__slackTerminal:{connectionId:'profile',tabId:7,generation:'generation'}}});
 await received;const b=await h.connect('profile');let replays=0;b.on('message',()=>replays++);
 assert.match(text((await pending).value),/NOT_READY/);assert.equal(replays,0);
});
test('dispatch carries deadline, propagates early caller cancellation and preserves permission codes',async t=>{
 const h=await setup(t);await h.register('profile');const ws=await h.connect('profile');
 const received=nextMessage(ws),pending=h.read();const bytes=await received;const input=Dispatch.parse(JSON.parse(bytes));
 assert.ok(input.expiresAt!==undefined&&input.expiresAt>Date.now());assert.ok(input.expiresAt<=Date.now()+100);
 ws.send(JSON.stringify({id:input.id,error:'PERMISSION_OFF'}));
 assert.equal(text((await pending).value),'PERMISSION_OFF');
 const controller=new AbortController();
 const message=nextMessage(ws);
 const aborted=fetch(h.service.origin+'/tools/call',{method:'POST',signal:controller.signal,headers:{Authorization:'Bearer '+secret,'Content-Type':'application/json'},body:JSON.stringify({name:'slack__read_thread',arguments:{__slackTerminal:{connectionId:'profile',tabId:7,generation:'generation'}}})}).catch(()=>{});
 const request=await message;const requestId=Dispatch.parse(JSON.parse(request)).id;
 const cancelled=nextMessage(ws);controller.abort();const cancel=await cancelled;
 assert.deepEqual(json(cancel),{type:'cancel',id:requestId});await aborted;
});

test('the bridge accepts exactly the extension IDs the service passed, whatever its own HOME is',async t=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'noscratch-child-home-')),previous=process.env.HOME;process.env.HOME=home;
 t.after(()=>{if(previous===undefined)delete process.env.HOME;else process.env.HOME=previous;fs.rmSync(home,{recursive:true,force:true});});
 const canonical='b'.repeat(32);
 const h=await setup(t,[canonical]);await h.register('canonical');await h.register('legacy');
 await h.connect('canonical','chrome-extension://'+canonical);
 await assert.rejects(h.connect('legacy','chrome-extension://'+LEGACY_EXTENSION_ID),/401/);
});
test('focus-tab reaches the extension socket outside the tool manifest and relays TAB_CLOSED',{timeout:3000},async t=>{
 const h=await setup(t);await h.register('profile');const ws=await h.connect('profile');
 const focus=()=>h.call({name:'product_focus_tab',arguments:{__slackTerminal:{connectionId:'profile',tabId:9,generation:'generation'}}});
 let received=nextMessage(ws),pending=focus();
 const first=z.looseObject({id:z.string(),type:z.literal('focus-tab'),tabId:z.number()}).parse(json(await received));
 assert.equal(first.tabId,9);
 ws.send(JSON.stringify({id:first.id,result:'ok'}));
 assert.equal((await pending).value.isError,undefined);
 received=nextMessage(ws);pending=focus();
 const second=Dispatch.parse(json(await received));
 ws.send(JSON.stringify({id:second.id,error:'TAB_CLOSED'}));
 assert.match(text((await pending).value),/TAB_CLOSED/);
 assert.match(text((await h.call({name:'product_focus_tab',arguments:{__slackTerminal:{connectionId:'profile',tabId:9,generation:'stale'}}})).value),/TARGET_MISMATCH/);
});
test('extension IDs given as a function are read again for each connection',async t=>{
 const ids=['b'.repeat(32)],added='c'.repeat(32);
 const h=await setup(t,()=>ids);await h.register('first');await h.register('second');
 await assert.rejects(h.connect('first','chrome-extension://'+added),/401/);
 ids.push(added);
 await h.connect('second','chrome-extension://'+added);
});
test('a file send of 30 MB with Japanese text reaches the extension whole; over 40 MB is refused',async t=>{
 const h=await setup(t);await h.register('a');const a=await h.connect('a');
 const data='A'.repeat(30*1024*1024);
 const received=nextMessage(a);
 const pending=h.call({name:'slack__send_files',arguments:{text:'報告'.repeat(50000),files:[{name:'報告.pdf',size:1,sha256:'a'.repeat(64),data}],__slackTerminal:{connectionId:'a',tabId:7,generation:'generation'}}});
 const m=z.looseObject({id:z.string(),tool:z.string(),expiresAt:z.number(),arguments:z.looseObject({text:z.string(),files:z.array(z.looseObject({data:z.string()}))})}).parse(JSON.parse(await received));
 assert.equal(m.tool,'slack__send_files');assert.equal(m.arguments.text,'報告'.repeat(50000));assert.equal(m.arguments.files[0]?.data.length,data.length);
 a.send(JSON.stringify({id:m.id,result:{messageId:'1'}}));assert.equal((await pending).status,200);
 const response=await fetch(h.service.origin+'/tools/call',{method:'POST',headers:{Authorization:'Bearer '+secret,'Content-Type':'application/json'},body:'x'.repeat(41*1024*1024)});
 assert.equal(response.status,413);
});
