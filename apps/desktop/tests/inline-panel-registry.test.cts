import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Session } from '@slack-terminal/runtime/types';
import { callable, loadModule, member, shape } from './helpers/typed-loaders-a.cjs';
// The registry is browser TypeScript transpiled per load; its results are validated where read.
const Registry=z.object({handle:callable,isBusy:callable,replies:callable});
function load(){const file=path.resolve(__dirname,'../../browser-extension/terminal/inline-panel-registry.ts');const exports=loadModule(file,{esModuleInterop:true});return {createInlineRegistry:(deps:Deps)=>shape(Registry,member(exports,'createInlineRegistry')(deps))};}
const Opened=z.object({status:z.unknown().optional(),key:z.unknown().optional(),sessionId:z.unknown().optional(),generation:z.unknown().optional()});
const Listed=z.array(z.object({key:z.unknown().optional()}));
const Store=z.object({records:z.array(z.unknown())});
const Command=z.object({op:z.unknown().optional(),appId:z.unknown().optional(),sessionId:z.unknown().optional(),generation:z.unknown().optional()});
const Target=z.object({sessionId:z.unknown().optional()});
const Started=z.object({id:z.string(),generation:z.string()});
const Note=z.object({key:z.unknown().optional(),state:z.unknown().optional()});
type Command=z.infer<typeof Command>;
type Listener=(event:unknown)=>void;
type Reply={ok:boolean;value?:unknown;code?:string;message?:string};
interface Connection{identity:{appId:string;clientId:string;cwd:string};closed:boolean;subscribe(fn:Listener):()=>boolean;onClose(fn:()=>void):()=>boolean;close():void;request(c:unknown):Promise<Reply>}
interface Deps{extensionId:string;bootstrap:()=>Promise<{runtimeVersion:string;instanceId:string;endpoint:string;publicKey:string;deviceToken:string}>;connect:()=>Promise<Connection>;resume:(bootstrap:unknown,command:unknown)=>Promise<unknown>;read:()=>Promise<unknown>;write:(value:unknown)=>Promise<void>;notifyParent:(owner:unknown,message:unknown)=>Promise<unknown>;now:()=>number}
const origin='chrome-extension://owned',page={id:'owned',url:'https://app.slack.com/client/T123456/C123456',tab:{id:7},frameId:0,documentId:'parent-document'};
const context=(ts='1710000000.000001')=>({workspaceId:'T123456',workspaceName:'Fixture',channelId:'C123456',messageTs:ts,threadTs:ts,messages:[{ts,author:'a',text:'private conversation must never persist'}],completeness:'partial',note:''});
const session=(id:string):Session=>({id,generation:'gen-'+id,title:'Codex',cwd:'/private/fixture',state:'running',exitCode:null,controller:null,cols:100,rows:28,sequence:0});
function fixture(){let saved:unknown={version:1,records:[]},live=true;const commands:Command[]=[],events=new Set<Listener>(),closedListeners=new Set<()=>void>(),notifications:{owner:unknown;m:unknown}[]=[];const sessions=new Map<string,Session>();const connection:Connection={identity:{appId:'runtime',clientId:'background',cwd:'/private/fixture'},closed:false,subscribe(fn){events.add(fn);return()=>events.delete(fn);},onClose(fn){closedListeners.add(fn);return()=>closedListeners.delete(fn);},close(){this.closed=true;for(const fn of closedListeners)fn();closedListeners.clear();},async request(raw){if(this.closed)throw Error('DISCONNECTED');const c=shape(Command,raw);commands.push(c);if(c.op==='list')return {ok:true,value:{appId:'runtime',sessions:[...sessions.values()]}};if(c.op==='reply-start'||c.op==='knowledge-start'){const s=session('s'+sessions.size);sessions.set(s.id,s);return {ok:true,value:s};}return {ok:true,value:null};}};
 const deps:Deps={extensionId:'owned',bootstrap:async()=>({runtimeVersion:'0.5.6',instanceId:'runtime',endpoint:'ws://127.0.0.1:123/terminal',publicKey:'key',deviceToken:'private-device-token'}),connect:async()=>connection,resume:async(_b,c)=>{const id=shape(Target,c).sessionId;return live?(typeof id==='string'?sessions.get(id):undefined)||null:null;},read:async()=>structuredClone(saved),write:async v=>{saved=structuredClone(v);},notifyParent:async(owner,m)=>notifications.push({owner,m}),now:()=>1000};
 return {deps,connection,commands,sessions,events,notifications,saved:()=>shape(Store,saved),setSaved:(v:unknown)=>saved=v,setLive:(v:boolean)=>live=v};}
const open=(ctx:Record<string,unknown>=context())=>({type:'inline:open',panelId:randomUUID(),requestId:randomUUID(),issuedAt:1000,captureId:randomUUID(),context:ctx});
test('worker restart restores metadata only, probes existing session and never replays launch',async()=>{
 const h=fixture(),r=load().createInlineRegistry(h.deps),msg=open(),a=shape(Opened,await r.handle(msg,page));assert.equal(a.status,'ready');
 assert.doesNotMatch(JSON.stringify(h.saved()),/private conversation|private-device-token|messages|captureId/);assert.doesNotMatch(JSON.stringify(a),/private-device-token|token/);
 const fresh=load().createInlineRegistry(h.deps);const list=shape(Listed,await fresh.handle({type:'inline:list'},page));assert.equal(list.length,1);
 assert.equal(shape(Opened,await fresh.handle({type:'inline:reveal',key:list[0]?.key},page)).status,'revealed');assert.equal(h.commands.filter(c=>c.op==='reply-start').length,1);
 h.setLive(false);assert.equal(shape(Opened,await fresh.handle({type:'inline:reveal',key:list[0]?.key},page)).status,'ended');assert.equal(h.commands.filter(c=>c.op==='reply-start').length,1);assert.equal(h.saved().records.length,0);
});
test('reveal asks the runtime to bring the bound reply forward; an older runtime asks for an app update',async()=>{
 const h=fixture(),r=load().createInlineRegistry(h.deps),a=shape(Opened,await r.handle(open(),page));
 assert.equal(shape(Opened,await r.handle({type:'inline:reveal',key:a.key},page)).status,'revealed');
 const reveal=h.commands.find(c=>c.op==='reply-reveal');assert.equal(reveal?.appId,'runtime');assert.equal(reveal?.sessionId,a.sessionId);assert.equal(reveal?.generation,a.generation);
 assert.equal(shape(Opened,await r.handle({type:'inline:reveal',key:a.key},{...page,tab:{id:8}})).status,'ended','another tab cannot reveal this reply');
 const original=h.connection.request;h.connection.request=async c=>shape(Command,c).op==='reply-reveal'?{ok:false,code:'INVALID_REQUEST',message:'Invalid command'}:original.call(h.connection,c);
 assert.equal(shape(Opened,await r.handle({type:'inline:reveal',key:a.key},page)).status,'upgrade-required');
 assert.equal(h.commands.filter(c=>c.op==='stop').length,0);assert.equal(h.saved().records.length,1);
});
test('Gmail tabs open and list Gmail chips without a URL workspace',async()=>{
 const h=fixture(),r=load().createInlineRegistry(h.deps),id='abcdef1234567890',thread='1234567890abcdef';
 const ctx={provider:'gmail',workspaceId:'GM'+'A'.repeat(24),workspaceName:'Gmail · test@example.com',accountEmail:'test@example.com',sourceUrl:'https://mail.google.com/mail/u/0/#inbox/abc',subject:'Subject',channelId:thread,threadTs:thread,messageTs:id,messages:[{ts:id,author:'a',text:'b'}],completeness:'partial',note:''};
 const sender={...page,url:'https://mail.google.com/mail/u/0/#inbox/abc',tab:{id:7,url:'https://mail.google.com/mail/u/0/#inbox/abc'}};
 const opened=shape(Opened,await r.handle(open(ctx),sender));assert.equal(opened.status,'ready');
 assert.equal(shape(Listed,await r.handle({type:'inline:list'},sender)).length,1);
 assert.equal(shape(Opened,await r.handle({type:'inline:end',key:opened.key},sender)).status,'closed');assert.equal(h.commands.filter(c=>c.op==='stop').length,1);
 await assert.rejects(Promise.resolve(r.handle(open(),sender)),/TARGET_MISMATCH/);
});
test('concurrent same-message opens spawn once; malformed store or untrusted document fails closed',async()=>{
 const h=fixture(),r=load().createInlineRegistry(h.deps);await Promise.all([r.handle(open(),page),r.handle(open(),page)]);assert.equal(h.commands.filter(c=>c.op==='reply-start').length,1);
 assert.equal(await r.handle(open(),{...page,documentId:undefined}),undefined);assert.equal(await r.handle(open(),{...page,frameId:3}),undefined);
 h.setSaved({version:1,records:[{sessionId:'forged'}]});await assert.rejects(Promise.resolve(load().createInlineRegistry(h.deps).handle(open(),page)));
});

test('a chip can end only its own authenticated existing session without creating another',async()=>{
 const h=fixture(),r=load().createInlineRegistry(h.deps),message=open(),a=shape(Opened,await r.handle(message,page));
 await r.handle({type:'inline:end',key:a.key},page);
 assert.equal(h.commands.filter(c=>c.op==='stop').length,1);assert.equal(h.commands.filter(c=>c.op==='reply-start').length,1);assert.equal(h.saved().records.length,0);
 const before=h.commands.length;await r.handle({type:'inline:end',key:a.key},{...page,tab:{id:8}});assert.equal(h.commands.length,before);
});
test('a shared pending launch must revalidate its existing binding before a second card can display it',async()=>{
 const h=fixture(),r=load().createInlineRegistry(h.deps);let release=()=>{};const original=h.connection.request;h.connection.request=async c=>{const result=await original.call(h.connection,c);if(shape(Command,c).op==='reply-start')await new Promise<void>(resolve=>release=resolve);return result;};
 const a=r.handle(open(),page);await new Promise(r=>setImmediate(r));const b=r.handle(open(),page);h.deps.resume=async()=>{throw Error('TARGET_MISMATCH');};release();await a;await assert.rejects(Promise.resolve(b),/TARGET_MISMATCH/);assert.equal(h.commands.filter(c=>c.op==='reply-start').length,1);
});
test('native removal is reconciled and notifies the page that shows the chip',async()=>{
 const h=fixture(),r=load().createInlineRegistry(h.deps),message=open(),a=shape(Opened,await r.handle(message,page));
 assert.equal(r.isBusy(),true,'a known running worker still needs bounded status monitoring');
 for(const fn of h.events)fn({type:'removed',sessionId:'s0',generation:'gen-s0',reason:'stopped'});await new Promise(r=>setImmediate(r));
 assert.equal(h.saved().records.length,0);assert.ok(h.notifications.some(n=>{const m=shape(Note,n.m);return m.key===a.key&&m.state==='stopped';}));assert.equal(r.isBusy(),false);
});
for(const kind of ['removed','exited'])test('late reply acknowledgement cannot persist a generation already '+kind,async()=>{
 const h=fixture(),r=load().createInlineRegistry(h.deps),request=h.connection.request;h.connection.request=async c=>{const response=await request.call(h.connection,c);if(shape(Command,c).op==='reply-start'){const value=shape(Started,response.value);for(const fn of h.events)fn(kind==='removed'?{type:'removed',sessionId:value.id,generation:value.generation,reason:'stopped'}:{type:'session',session:{...value,state:'exited',exitCode:1}});}return response;};
 await assert.rejects(Promise.resolve(r.handle(open(),page)),/SESSION_EXPIRED/);await new Promise(r=>setImmediate(r));assert.equal(h.saved().records.length,0);
});
test('restart directory removes a session stopped while the background was absent without launching',async()=>{
 const h=fixture(),r=load().createInlineRegistry(h.deps);await r.handle(open(),page);h.sessions.clear();
 const fresh=load().createInlineRegistry(h.deps);assert.deepEqual(await fresh.handle({type:'inline:list'},page),[]);assert.equal(h.saved().records.length,0);assert.equal(h.commands.filter(c=>c.op==='reply-start').length,1);
});

test('Chatwork same-document room navigation uses the current browser tab URL',async()=>{
 const h=fixture(),r=load().createInlineRegistry(h.deps),ts='2154944676384604160';
 const ctx={provider:'chatwork',workspaceId:'CW222222',workspaceName:'Chatwork',channelId:'222222',threadTs:ts,messageTs:ts,messages:[{ts,author:'fixture',text:'fixture'}],completeness:'partial',note:''};
 const sender={...page,url:'https://www.chatwork.com/#!rid111111',tab:{id:7,url:'https://www.chatwork.com/#!rid222222'}};
 assert.equal(shape(Opened,await r.handle(open(ctx),sender)).status,'ready');
 await assert.rejects(Promise.resolve(r.handle(open({...ctx,workspaceId:'CW111111',channelId:'111111'}),sender)),/TARGET_MISMATCH/);
 const crossOrigin={...sender,tab:{id:7,url:'https://app.slack.com/client/T123456/C123456'}};
 assert.equal(await r.handle(open(),crossOrigin),undefined);
});

test('X tabs list and open X cards without a URL workspace, but never other providers',async()=>{
 const h=fixture(),r=load().createInlineRegistry(h.deps),id='1234567890';
 const ctx={provider:'x',mode:'quote',workspaceId:'XA'+'A'.repeat(24),workspaceName:'X · @haru',accountHandle:'haru',channelId:id,threadTs:'quote',messageTs:id,messages:[{ts:id,author:'other',text:'post'}],completeness:'partial',note:''};
 const sender={...page,url:'https://x.com/home',tab:{id:7,url:'https://x.com/home'}};
 const opened=shape(Opened,await r.handle(open(ctx),sender));assert.equal(opened.status,'ready');
 assert.equal(shape(Listed,await r.handle({type:'inline:list'},sender)).length,1);
 await assert.rejects(Promise.resolve(r.handle(open(),sender)),/TARGET_MISMATCH/);
});

const Replies=z.object({replies:z.array(z.object({key:z.string(),provider:z.string(),label:z.string(),tab:z.enum(['open','closed']),canReopen:z.boolean(),pending:z.boolean().optional(),unconfirmed:z.boolean().optional(),problem:z.string().optional()}))});
const Status=z.object({status:z.string()});
function tabFixture(h:ReturnType<typeof fixture>,{runtimeVersion='0.5.24'}={}){
 const openTabs=new Set<number>([7]);const created:string[]=[];const rebinds:unknown[]=[];const refreshed:number[]=[];let rebindResult:'ok'|'mismatch'='ok';let clock=1000;let nextTab=9;
 const tabs={get:async(id:number)=>{if(!openTabs.has(id))throw Error('No tab');return {id,windowId:1};},update:async()=>({}),create:async(p:{url:string})=>{created.push(p.url);const id=nextTab++;openTabs.add(id);await new Promise(r=>setTimeout(r,5));return {id};}};
 const windows={update:async()=>({})};
 const deps={...h.deps,now:()=>clock,refreshTab:async(id:number)=>{refreshed.push(id);},popupUrl:origin+'/popup.html',tabs,windows,bootstrap:async()=>({runtimeVersion,instanceId:'runtime',endpoint:'ws://127.0.0.1:123/terminal',publicKey:'key',deviceToken:'private-device-token'}),
  rebind:async(_b:unknown,c:unknown)=>{rebinds.push(c);if(rebindResult==='mismatch')throw Error('TARGET_MISMATCH');return h.sessions.get(String(shape(Target,c).sessionId))||null;}};
 return {deps,openTabs,created,rebinds,refreshed,setRebind:(v:'ok'|'mismatch')=>rebindResult=v,advance:(ms:number)=>{clock+=ms;}};
}
const panel={id:'owned',url:origin+'/popup.html'};
const reopened={...page,tab:{id:9},documentId:'reopened-document'};
test('side panel lists running replies with tab state; content scripts cannot use replies messages',async()=>{
 const h=fixture(),t=tabFixture(h),r=load().createInlineRegistry(t.deps);await r.handle(open(),page);
 let list=shape(Replies,await r.replies({type:'replies:list'},panel));
 assert.equal(list.replies.length,1);assert.equal(list.replies[0]?.tab,'open');assert.equal(list.replies[0]?.label,'Fixture');assert.equal(list.replies[0]?.canReopen,true);
 assert.doesNotMatch(JSON.stringify(h.saved()),/private conversation/);
 assert.equal(await r.replies({type:'replies:list'},page),undefined);
 t.openTabs.delete(7);list=shape(Replies,await r.replies({type:'replies:list'},panel));assert.equal(list.replies[0]?.tab,'closed');
});
test('reopen refuses while the original tab still exists',async()=>{
 const h=fixture(),t=tabFixture(h),r=load().createInlineRegistry(t.deps);await r.handle(open(),page);
 const key=shape(Replies,await r.replies({type:'replies:list'},panel)).replies[0]?.key;
 assert.equal(shape(Status,await r.replies({type:'replies:reopen',key},panel)).status,'not-closed');assert.deepEqual(t.created,[]);
});
test('reopened tab adopts the record after reply-rebind succeeds',async()=>{
 const h=fixture(),t=tabFixture(h),r=load().createInlineRegistry(t.deps);await r.handle(open(),page);
 const key=shape(Replies,await r.replies({type:'replies:list'},panel)).replies[0]?.key;t.openTabs.delete(7);
 assert.equal(shape(Status,await r.replies({type:'replies:reopen',key},panel)).status,'opening');assert.deepEqual(t.created,['https://app.slack.com/client/T123456/C123456']);
 const listed=shape(Listed,await r.handle({type:'inline:list'},reopened));assert.equal(listed.length,1);
 assert.deepEqual(t.rebinds,[{op:'reply-rebind',instanceId:'runtime',sessionId:'s0',generation:'gen-s0',fromTabId:7,toTabId:9}]);
 assert.equal(shape(Listed,await r.handle({type:'inline:list'},page)).length,0,'the closed tab no longer owns the record');
 assert.equal(shape(Opened,await r.handle({type:'inline:reveal',key:listed[0]?.key},reopened)).status,'revealed');
 assert.equal(h.commands.filter(c=>c.op==='reply-start').length,1,'reopen never starts another LLM');
});
test('adoption waits for the reopened page and rebinds once the target appears',async()=>{
 const h=fixture(),t=tabFixture(h),r=load().createInlineRegistry(t.deps);await r.handle(open(),page);
 const key=shape(Replies,await r.replies({type:'replies:list'},panel)).replies[0]?.key;t.openTabs.delete(7);
 await r.replies({type:'replies:reopen',key},panel);t.setRebind('mismatch');
 assert.equal(shape(Listed,await r.handle({type:'inline:list'},reopened)).length,0,'page not ready yet');
 let row=shape(Replies,await r.replies({type:'replies:list'},panel)).replies[0];assert.equal(row?.pending,true);assert.equal(row?.problem,undefined);
 t.setRebind('ok');t.advance(3000);
 const rows=shape(Replies,await r.replies({type:'replies:list'},panel)).replies;assert.equal(rows.length,1);assert.equal(rows[0]?.pending,undefined);assert.equal(rows[0]?.tab,'open');
 assert.deepEqual(t.refreshed,[9],'the reopened page is told to show its card');
 assert.equal(shape(Listed,await r.handle({type:'inline:list'},reopened)).length,1);
 assert.equal(h.commands.filter(c=>c.op==='reply-start').length,1);
});
test('adoption that never matches expires, keeps the original record and reports it',async()=>{
 const h=fixture(),t=tabFixture(h),r=load().createInlineRegistry(t.deps);await r.handle(open(),page);
 const key=shape(Replies,await r.replies({type:'replies:list'},panel)).replies[0]?.key;t.openTabs.delete(7);t.setRebind('mismatch');
 await r.replies({type:'replies:reopen',key},panel);
 assert.equal(shape(Listed,await r.handle({type:'inline:list'},reopened)).length,0);
 t.advance(121000);
 const row=shape(Replies,await r.replies({type:'replies:list'},panel)).replies[0];assert.equal(row?.key,key);assert.equal(row?.pending,undefined);assert.equal(row?.problem,'TARGET_MISMATCH');
});
test('side panel drops replies whose LLM ended while the worker was away',async()=>{
 const h=fixture(),t=tabFixture(h),r0=load().createInlineRegistry(t.deps);await r0.handle(open(),page);
 h.sessions.clear();const r=load().createInlineRegistry(t.deps);t.openTabs.delete(7);
 assert.equal(shape(Replies,await r.replies({type:'replies:list'},panel)).replies.length,0);
});
test('side panel marks saved replies unconfirmed when the runtime cannot be reached',async()=>{
 const h=fixture(),t=tabFixture(h),r0=load().createInlineRegistry(t.deps);await r0.handle(open(),page);
 const r=load().createInlineRegistry({...t.deps,connect:async()=>{throw Error('STOPPED');}});
 const row=shape(Replies,await r.replies({type:'replies:list'},panel)).replies[0];assert.equal(row?.unconfirmed,true);assert.equal(row?.canReopen,false);
});
test('a second reopen while one is pending focuses the pending tab instead of opening another',async()=>{
 const h=fixture(),t=tabFixture(h),r=load().createInlineRegistry(t.deps);await r.handle(open(),page);
 const key=shape(Replies,await r.replies({type:'replies:list'},panel)).replies[0]?.key;t.openTabs.delete(7);t.setRebind('mismatch');
 const results=await Promise.all([r.replies({type:'replies:reopen',key},panel),r.replies({type:'replies:reopen',key},panel)]);
 assert.deepEqual(results.map(v=>shape(Status,v).status),['opening','opening']);assert.equal(t.created.length,1);
 await r.replies({type:'replies:reopen',key},panel);assert.equal(t.created.length,1);
});
test('old runtime asks for an app update before rebinding',async()=>{
 const h=fixture(),t=tabFixture(h,{runtimeVersion:'0.5.23'}),r=load().createInlineRegistry(t.deps);await r.handle(open(),page);
 const key=shape(Replies,await r.replies({type:'replies:list'},panel)).replies[0]?.key;t.openTabs.delete(7);
 assert.equal(shape(Status,await r.replies({type:'replies:reopen',key},panel)).status,'upgrade-required');assert.deepEqual(t.created,[]);
});
test('records saved before this version show the closed tab without a reopen button',async()=>{
 const h=fixture(),t=tabFixture(h),r0=load().createInlineRegistry(t.deps);await r0.handle(open(),page);
 const saved=h.saved();h.setSaved({version:1,records:saved.records.map(record=>{const {url:_url,label:_label,...rest}=z.object({url:z.unknown().optional(),label:z.unknown().optional()}).passthrough().parse(record);return rest;})});
 const r=load().createInlineRegistry(t.deps);t.openTabs.delete(7);
 const row=shape(Replies,await r.replies({type:'replies:list'},panel)).replies[0];assert.equal(row?.canReopen,false);
 assert.equal(shape(Status,await r.replies({type:'replies:reopen',key:row?.key},panel)).status,'no-url');
});
test('a session list taken before a new reply starts never deletes that reply',async()=>{
 const h=fixture(),t=tabFixture(h),r=load().createInlineRegistry(t.deps);await r.handle(open(),page);
 const original=h.connection.request.bind(h.connection);let release=()=>{};let captured:()=>void=()=>{};const capturedNow=new Promise<void>(res=>captured=res);let hold=true;
 h.connection.request=async(raw:unknown)=>{const c=shape(Command,raw);if(c.op==='list'&&hold){hold=false;const value=await original(raw);captured();await new Promise<void>(res=>release=res);return value;}return original(raw);};
 t.advance(5000);const listing=r.replies({type:'replies:list'},panel);await capturedNow;
 await r.handle(open(context('1710000001.000001')),page);assert.equal(h.saved().records.length,2);
 release();await listing;
 assert.equal(h.saved().records.length,2,'the reply started after the snapshot survives');
 assert.equal(shape(Listed,await r.handle({type:'inline:list'},page)).length,2);
});
test('a replaced session at the same key is not deleted by a snapshot of the old one',async()=>{
 const h=fixture(),t=tabFixture(h),r=load().createInlineRegistry(t.deps);await r.handle(open(),page);
 const original=h.connection.request.bind(h.connection);let release=()=>{};let captured:()=>void=()=>{};const capturedNow=new Promise<void>(res=>captured=res);let hold=true;
 h.connection.request=async(raw:unknown)=>{const c=shape(Command,raw);if(c.op==='list'&&hold){hold=false;const value=await original(raw);captured();await new Promise<void>(res=>release=res);return value;}return original(raw);};
 t.advance(5000);const listing=r.replies({type:'replies:list'},panel);await capturedNow;
 h.sessions.delete('s0');h.sessions.set('filler',session('filler'));await r.handle(open(),page);const replaced=h.saved().records.length;assert.match(JSON.stringify(h.saved()),/"sessionId":"s1"/);
 release();await listing;
 assert.equal(h.saved().records.length,replaced,'the newer session at the same message keeps its record');
});

const titled={...page,tab:{id:7,url:'https://app.slack.com/client/T123456/C123456',title:'general - Slack'}};
const knowledgeOpen=(excerpt='残したい要点')=>({...open(),knowledge:{excerpt}});
test('a bookmark starts knowledge-start with the page as source, separate from the reply on the same message',async()=>{
 const h=fixture(),raw:Record<string,string|number|object>[]=[];const original=h.connection.request;h.connection.request=async c=>{raw.push(z.record(z.string(),z.union([z.string(),z.number(),z.object({}).loose()])).parse(c));return original.call(h.connection,c);};
 const r=load().createInlineRegistry({...h.deps,bootstrap:async()=>({runtimeVersion:'0.6.12',instanceId:'runtime',endpoint:'ws://127.0.0.1:123/terminal',publicKey:'key',deviceToken:'private-device-token'})});
 const reply=shape(Opened,await r.handle(open(),titled)),knowledge=shape(Opened,await r.handle(knowledgeOpen(),titled));
 assert.equal(reply.status,'ready');assert.equal(knowledge.status,'ready');assert.notEqual(knowledge.key,reply.key);assert.notEqual(knowledge.sessionId,reply.sessionId);
 const started=raw.map(c=>shape(z.object({op:z.string(),knowledge:z.object({excerpt:z.string(),sourceUrl:z.string(),sourceTitle:z.string()}).optional()}),c)).filter(c=>c.op==='knowledge-start');
 assert.equal(started.length,1);assert.deepEqual(started[0]?.knowledge,{excerpt:'残したい要点',sourceUrl:'https://app.slack.com/client/T123456/C123456',sourceTitle:'general - Slack'});
 assert.equal(shape(Opened,await r.handle(knowledgeOpen(),titled)).key,knowledge.key);
 assert.equal(raw.filter(c=>shape(Command,c).op==='knowledge-start').length,1,'the running knowledge LLM is reused');
 const listed=z.array(z.object({key:z.string(),purpose:z.string().optional()})).parse(await load().createInlineRegistry(h.deps).handle({type:'inline:list'},titled));
 assert.deepEqual(listed.map(e=>e.purpose).sort(),['knowledge',undefined].sort());
});
test('an app too old for knowledge-start asks for an update and starts nothing',async()=>{
 const h=fixture(),r=load().createInlineRegistry({...h.deps,bootstrap:async()=>({runtimeVersion:'0.6.11',instanceId:'runtime',endpoint:'ws://127.0.0.1:123/terminal',publicKey:'key',deviceToken:'private-device-token'})});
 await assert.rejects(async()=>{await r.handle(knowledgeOpen(),titled);},/UPGRADE_REQUIRED/);
 assert.equal(h.commands.some(c=>c.op==='knowledge-start'),false);
});

const exploreOpen=()=>({...open(),explore:true});
const runtimeAt=(version:string)=>async()=>({runtimeVersion:version,instanceId:'runtime',endpoint:'ws://127.0.0.1:123/terminal',publicKey:'key',deviceToken:'private-device-token'});
test('the explore button starts reply-start with explore and uses the message reply key',async()=>{
 const h=fixture(),raw:Record<string,unknown>[]=[];const original=h.connection.request;h.connection.request=async c=>{raw.push(z.record(z.string(),z.unknown()).parse(c));return original.call(h.connection,c);};
 const explored=shape(Opened,await load().createInlineRegistry({...h.deps,bootstrap:runtimeAt('0.6.15')}).handle(exploreOpen(),titled));
 assert.equal(explored.status,'ready');
 const started=raw.filter(c=>c.op==='reply-start');assert.equal(started.length,1);assert.equal(started[0]?.explore,'knowledge');
 const fresh=fixture(),plain=shape(Opened,await load().createInlineRegistry({...fresh.deps,bootstrap:runtimeAt('0.6.15')}).handle(open(),titled));
 assert.equal(explored.key,plain.key,'the explore reply and the plain reply share one slot per message');
});
test('an app too old for the explore reply asks for an update and starts nothing',async()=>{
 const h=fixture(),r=load().createInlineRegistry({...h.deps,bootstrap:runtimeAt('0.6.14')});
 await assert.rejects(async()=>{await r.handle(exploreOpen(),titled);},/UPGRADE_REQUIRED/);
 assert.equal(h.commands.filter(c=>c.op==='reply-start').length,0);
});
test('explore and a knowledge excerpt together are refused',async()=>{
 const h=fixture(),r=load().createInlineRegistry({...h.deps,bootstrap:runtimeAt('0.6.15')});
 await assert.rejects(async()=>{await r.handle({...knowledgeOpen(),explore:true},titled);},/INVALID_REQUEST/);
 assert.equal(h.commands.length,0);
});
