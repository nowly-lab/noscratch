import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {createSessionManager} from '../src/sessions.cjs';
import {prepareServiceUpdate,probeIdentity,statusService} from '../src/service-owner.cjs';
import {managementCredential} from '../src/settings.cjs';
import {serve} from '../../../apps/local-server/src/main.cjs';
import {makeRuntime,type FixtureCapture} from './fixtures/runtime.cjs';
import {upstream,target} from './provider-harness.cjs';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js' with {'resolution-mode':'import'};
import type {Pty,PtyExit,Response,Session} from '../src/types.cjs';
const Operations=z.record(z.string(),z.looseObject({state:z.unknown().optional(),result:z.looseObject({code:z.unknown().optional(),ok:z.unknown().optional()}).optional()}));
// A failed response carries its code; a successful session response carries the session.
const codeOf=(response:Response):string|undefined=>response.ok?undefined:response.code;
function sessionOf(response:Response):Session{
 const value=response.ok?response.value:null;
 if(value===null||!('id' in value)||!('generation' in value)||!('state' in value))throw Error('Expected a session response');
 return value;
}
const pty=():Pty=>({write(){},resize(){},onData(){},onExit(){},kill(){throw Error('Update must not kill a session');}});
function profile(t:TestContext){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'update-admission-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}
const create=(m:{appId:string})=>({op:'create',appId:m.appId,requestId:randomUUID(),title:'Work',cwd:os.tmpdir()});
test('create before admission stays busy; admission before queued create fences spawn',async()=>{
 let spawned=0;const m=createSessionManager({cwd:os.tmpdir(),shell:'/bin/sh',spawn:()=>{spawned++;return pty();}});
 const work=m.request('client',create(m));const admission=m.prepareUpdate();
 assert.equal((await work).ok,true);assert.equal((await admission).status,'busy');assert.equal(spawned,1);
 const idle=createSessionManager({cwd:os.tmpdir(),shell:'/bin/sh',spawn:()=>{throw Error('fenced');}});
 const gate=idle.prepareUpdate();const late=idle.request('client',create(idle));
 assert.equal((await gate).status,'ready');assert.equal(codeOf(await late),'UPDATE_PENDING');
});
test('asynchronous reply preparation reservation blocks admission and fence rejects later preparation',async()=>{
 const m=createSessionManager({cwd:os.tmpdir(),shell:'/bin/sh',spawn:pty});
 const release=m.beginUpdateWork();assert.equal((await m.prepareUpdate()).status,'busy');release();
 assert.equal((await m.prepareUpdate()).status,'ready');assert.throws(()=>m.beginUpdateWork(),{code:'UPDATE_PENDING'});
});
test('real owned idle service stops under owner lock without STOPPED marker and keeps explicit marker',async t=>{
 const dir=profile(t);const service=await serve({profile:dir,staticRoot:dir,defaultCwd:dir,spawnPty:pty,providerFactory:()=>null});t.after(()=>service.stop());
 fs.writeFileSync(path.join(dir,'service-stopped.json'),'existing',{mode:0o600});
 assert.equal((await prepareServiceUpdate({profile:dir})).status,'ready');await service.closed;
 assert.equal(fs.readFileSync(path.join(dir,'service-stopped.json'),'utf8'),'existing');
 assert.equal(fs.existsSync(path.join(dir,'service-running.lock')),false);
});
test('active real service refuses update, foreign token and stale instance cannot prepare it',async t=>{
 const dir=profile(t);let killed=0,exit:((event:PtyExit)=>void)|undefined;const service=await serve({profile:dir,staticRoot:dir,defaultCwd:dir,spawnPty:()=>({...pty(),onExit(fn){exit=fn;},kill(){killed++;exit?.({exitCode:0});}}),providerFactory:()=>null});t.after(()=>service.stop());
 assert.equal((await service.runtime.manager.request('client',create(service.runtime.manager))).ok,true);
 assert.equal((await prepareServiceUpdate({profile:dir})).status,'busy');assert.equal(killed,0);
 assert.equal(await probeIdentity({descriptor:service.descriptor,credential:'foreign',command:'service-prepare-update'}),null);
 assert.equal(await probeIdentity({descriptor:{...service.descriptor,instanceId:'foreign'},credential:managementCredential({profile:dir}),command:'service-prepare-update'}),null);
 assert.equal((await statusService({profile:dir}))?.instanceId,service.descriptor.instanceId);
});
test('old runtime and unknown live profile fail closed without sending stop',async t=>{
 const dir=profile(t);const descriptor={protocolVersion:2,minProtocolVersion:2,maxProtocolVersion:2,instanceId:'old',endpoint:'ws://127.0.0.1:1/terminal',mcpEndpoint:null,publicKey:Buffer.alloc(32).toString('base64'),pid:process.pid,capabilities:['terminal']};
 fs.writeFileSync(path.join(dir,'service.json'),JSON.stringify(descriptor),{mode:0o600});managementCredential({profile:dir,create:true});const commands:(string|undefined)[]=[];
 await assert.rejects(prepareServiceUpdate({profile:dir,probeIdentity:async input=>{commands.push(input.command);return descriptor;}}),{code:'UNSUPPORTED'});
 assert.deepEqual(commands,['service-status']);
 fs.unlinkSync(path.join(dir,'service.json'));fs.mkdirSync(path.join(dir,'service-running.lock'),{mode:0o700});
 await assert.rejects(prepareServiceUpdate({profile:dir}),{code:'UNSUPPORTED'});
});
test('real reply manager keeps admission busy while authenticated capture resolution awaits',async t=>{
 let resolve:((capture:FixtureCapture)=>void)|undefined,entered:(()=>void)|undefined;const started=new Promise<void>(r=>entered=r);
 const rt=await makeRuntime({resolveCapture:()=>{entered?.();return new Promise<FixtureCapture>(r=>resolve=r);}});t.after(()=>rt.cleanup());
 const context={workspaceId:'T123456',workspaceName:'Fixture',channelId:'C123456',messageTs:'1710000000.000001',threadTs:'1710000000.000001',messages:[{ts:'1710000000.000001',author:'User',text:'Reply'}],completeness:'complete',note:''};
 const pending=rt.command('client','reply-start',{requestId:'reply',issuedAt:0,captureId:'capture',context});
 await started;assert.equal((await rt.manager.prepareUpdate()).status,'busy');assert.equal(rt.processes.length,0);
 resolve?.({target:{provider:'slack',connectionId:'trusted',workspaceId:context.workspaceId,accountId:'U123456',conversationId:context.channelId,threadId:context.threadTs,messageId:context.messageTs}});
 assert.equal((await pending).ok,true);assert.equal(rt.processes.length,1);assert.equal((await rt.manager.prepareUpdate()).status,'busy');
});
test('pending teardown failure blocks update until resource cleanup succeeds',async()=>{
 let refuse=true;const m=createSessionManager({cwd:os.tmpdir(),shell:'/bin/sh',onDiagnostic(){},spawn:()=>({...pty(),kill(){if(refuse)throw Error('still owns resources');}})});
 const session=sessionOf(await m.request('client',create(m)));
 await m.request('client',{op:'stop',appId:m.appId,requestId:'stop',sessionId:session.id,generation:session.generation});
 assert.equal(m.list().length,0);assert.equal((await m.prepareUpdate()).status,'busy');
 refuse=false;await m.reapIdle();assert.equal((await m.prepareUpdate()).status,'ready');
});
test('unknown acknowledgement is never resent and exact-generation retirement is required',async t=>{
 const dir=profile(t);const d={protocolVersion:2,minProtocolVersion:2,maxProtocolVersion:2,instanceId:'owned',endpoint:'ws://127.0.0.1:1/terminal',mcpEndpoint:null,publicKey:Buffer.alloc(32).toString('base64'),pid:process.pid,capabilities:['terminal','service-update-admission']};
 fs.writeFileSync(path.join(dir,'service.json'),JSON.stringify(d),{mode:0o600});managementCredential({profile:dir,create:true});
 let mutations=0;
 await assert.rejects(prepareServiceUpdate({profile:dir,probeIdentity:async({command})=>command==='service-status'?d:(mutations++,null)}),{code:'UNSUPPORTED'});assert.equal(mutations,1);
 fs.unlinkSync(path.join(dir,'service-update.json'));
 await assert.rejects(prepareServiceUpdate({profile:dir,timeoutMs:20,probeIdentity:async()=>({...d,status:'ready'})}),{code:'UPDATE_TIMEOUT'});
 fs.unlinkSync(path.join(dir,'service-update.json'));
 await assert.rejects(prepareServiceUpdate({profile:dir,probeIdentity:async({command})=>{if(command==='service-prepare-update')fs.writeFileSync(path.join(dir,'service.json'),JSON.stringify({...d,instanceId:'replacement'}),{mode:0o600});return {...d,status:'ready'};}}),{code:'UPDATE_CHANGED'});
});

test('idle update creates no ordinary STOPPED marker and absent service is ready',async t=>{
 const dir=profile(t);assert.equal((await prepareServiceUpdate({profile:dir})).status,'ready');
 fs.unlinkSync(path.join(dir,'service-update.json'));
 const service=await serve({profile:dir,staticRoot:dir,defaultCwd:dir,spawnPty:pty,providerFactory:()=>null});t.after(()=>service.stop());
 const admitted=await prepareServiceUpdate({profile:dir});assert.equal(admitted.status,'ready');assert.equal(admitted.instanceId,service.descriptor.instanceId);
 assert.equal(fs.existsSync(path.join(dir,'service-stopped.json')),false);
});
for (const completion of ['success','unknown']) test(`real reply removal preserves unresolved MCP mutation reservation until ${completion} settlement`, {timeout:5000},async t=>{
 const harness=await upstream();const provider=Object.assign(harness,{start:async()=>{},stop:()=>harness.disconnect()});
 let token:string|undefined,entered:(()=>void)|undefined,finish:((value:CallToolResult)=>void)|undefined;
 const accepted=new Promise<void>(r=>entered=r),delayed=new Promise<CallToolResult>(r=>finish=r);
 const result=(value:object):CallToolResult=>({content:[{type:'text',text:JSON.stringify(value)}]});
 provider.setHandler(async call=>{
   if(call.name.endsWith('inspect_context'))return result((({connectionId,...identity})=>identity)(target));
   entered?.();return delayed;
 });
 const rt=await makeRuntime({providerFactory:()=>provider,spawnReply:(_prompt,options)=>{
   token=options.mcp?.token;return {onData(){},onExit(){},kill(){},write(){},resize(){}};
 },resolveCapture:async()=>({target})});
 t.after(()=>rt.cleanup());
 const context={workspaceId:target.workspaceId,workspaceName:'Fixture',channelId:target.conversationId,messageTs:target.messageId,threadTs:target.threadId,messages:[{ts:target.messageId,author:'User',text:'Reply'}],completeness:'complete',note:''};
 const reply=await rt.command('panel','reply-start',{requestId:'pending-mutation',issuedAt:0,captureId:'capture',context});assert.equal(reply.ok,true);const replySession=sessionOf(reply);
 const descriptor=await rt.start();if(!descriptor.mcpEndpoint)throw Error('MCP endpoint missing');
 const {Client}=await import('@modelcontextprotocol/sdk/client/index.js');
 const {StreamableHTTPClientTransport}=await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
 const client=new Client({name:'update-test',version:'1'});t.after(()=>client.close());
 await client.connect(new StreamableHTTPClientTransport(new URL(descriptor.mcpEndpoint),{requestInit:{headers:{Authorization:`Bearer ${token}`}}}));
 // The LLM's send only waits for the user; pressing 送信 in the app starts the mutation.
 assert.equal((await client.callTool({name:'slack__send_message',arguments:{operationId:'pending-update-send',text:'draft'}})).isError,false);
 const listed=rt.replyControl.list();const waiting=listed.ok&&listed.value&&'pending' in listed.value?listed.value.pending[0]:undefined;
 if(!waiting)throw Error('Pending send missing');
 const pending=rt.replyControl.confirm({sessionId:replySession.id,sendId:waiting.sendId,text:'draft'});
 await accepted;
 await rt.command('panel','stop',{requestId:'remove-reply',sessionId:replySession.id,generation:replySession.generation});
 assert.equal(rt.manager.list().length,0);
 // Let revocation/server-close callbacks run: transport cancellation is not proof
 // that a provider's accepted mutation has completed.
 await new Promise(r=>setImmediate(r));
 const admission=await rt.manager.prepareUpdate();
 if (completion === 'unknown') await provider.disconnect();
 finish?.(result({sent:true}));
 for(let n=0;n<10;n++)await new Promise(r=>setImmediate(r));
 assert.equal(admission.status,'busy');
 const operation=Operations.parse(JSON.parse(fs.readFileSync(path.join(rt.profile,'operations.json'),'utf8')))[waiting.sendId];
 assert.equal(operation.state,'finished');
 if (completion === 'unknown') assert.equal(operation.result?.code,'OUTCOME_UNKNOWN');
 else assert.equal(operation.result?.ok,true);
 assert.equal((await rt.manager.prepareUpdate()).status,'ready');
 assert.equal(provider.calls.filter(call=>call.name==='slack__send_message').length,1);
 await client.close();assert.equal((await pending).ok,completion==='success');
});
