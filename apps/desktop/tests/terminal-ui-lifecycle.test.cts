import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { FunctionComponent } from 'react';
import ts from 'typescript';
import { z } from 'zod';
import type { Window } from 'happy-dom';
import type { PendingSend, ReplyMeta, Response, ServerEvent, Session } from '@slack-terminal/runtime/types';
import { makeRuntime } from '../../../packages/slack-terminal-runtime/tests/fixtures/runtime.cjs';
import { globalValue, instance, loadModule, shape, type Callable, type RequireOverride } from './helpers/typed-loaders-a.cjs';
function deferred<T>():{promise:Promise<T>;resolve:(value:T)=>void;snapshot?:T}{let resolve:(value:T)=>void=()=>{};const promise=new Promise<T>(r=>resolve=r);return {promise,resolve};}
// Commands the renderer sends and runtime responses are validated where these tests read them.
const Command=z.object({op:z.unknown().optional(),requestId:z.unknown().optional(),appId:z.unknown().optional(),cols:z.unknown().optional(),rows:z.unknown().optional(),data:z.unknown().optional()});
type Command=z.infer<typeof Command>;
const Created=z.object({id:z.string(),generation:z.string()});
const Listed=z.object({sessions:z.array(z.unknown())});
const valueOf=(response:Response):unknown=>response.ok?response.value:undefined;
type Listener=(event:ServerEvent)=>void;
type AppComponent=FunctionComponent<Record<string,unknown>>;
// The renderer component is transpiled on the fly; its call signature cannot be checked, so the
// guard checks callability and FunctionComponent's only typed optional member (propTypes is `any`).
function isComponent(value:unknown):value is AppComponent{if(typeof value!=='function')return false;const displayName:unknown=Reflect.get(value,'displayName');return displayName===undefined||typeof displayName==='string';}
interface Hooks{terminal?:FakeTerminal;dimensions?:()=>{cols:number;rows:number}|null}
interface FakeTerminal{options:Record<string,unknown>;textarea:{readOnly:boolean};intent?:Callable;data?:Callable}
function invoke<A extends unknown[]>(fn:((...args:A)=>unknown)|undefined,...args:A){if(!fn)throw TypeError('hook is not a function');return fn(...args);}
// createRoot takes a DOM container; HTMLElement here is the happy-dom class installed as a global.
const container=(element:unknown)=>instance(element,HTMLElement);
const keys=['window','document','navigator','HTMLElement','ResizeObserver','sessionStorage','IS_REACT_ACT_ENVIRONMENT'] as const;
function installGlobals(w:Window,overrides:{ResizeObserver?:unknown}={}){
 const saved=new Map(keys.map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
 for(const key of keys)Object.defineProperty(globalThis,key,{configurable:true,writable:true,value:key==='IS_REACT_ACT_ENVIRONMENT'?true:key==='window'?w:key==='ResizeObserver'&&'ResizeObserver' in overrides?overrides.ResizeObserver:globalValue(w,key)});
 return ()=>{for(const key of keys){const descriptor=saved.get(key);if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);}};
}
// React and react-dom must load only after the DOM globals exist, as before.
async function react(){const React=(await import('react')).default;const {createRoot}=(await import('react-dom/client')).default;return {React,act:React.act,createRoot};}
function loadApp(w:Window,transport:unknown,hooks:Hooks={},componentFile="App.tsx"):AppComponent{
 const filename=path.resolve(__dirname,'../terminal/'+componentFile);
 const dispose=()=>({dispose(){}});
 class Terminal implements FakeTerminal{
  options:Record<string,unknown>;textarea:{readOnly:boolean};_core:unknown;declare intent?:Callable;declare data?:Callable;
  constructor(){hooks.terminal=this;this.options={};this.textarea=w.document.createElement("textarea");this._core={_selectionService:{shouldForceSelection(){return false;}},coreService:{onUserInput:(fn:Callable)=>{this.intent=fn;return dispose();}}};}
  loadAddon(){} open(){} attachCustomKeyEventHandler(){} getSelection(){return '';} onSelectionChange(){return dispose();} onData(fn:Callable){this.data=fn;return dispose();} focus(){} resize(){} reset(){} write(_data:unknown,done?:()=>void){done?.();} dispose(){}
 }
 const jsx={jsx:ts.JsxEmit.ReactJSX};
 const override:RequireOverride=(id,fallback)=>{
  if(id.endsWith('.css'))return {};
  if(id==='./ReplyChoices')return loadModule(path.resolve(path.dirname(filename),'ReplyChoices.tsx'),jsx,override);
  if(id==='./TerminalPane')return loadModule(path.resolve(path.dirname(filename),'TerminalPane.tsx'),jsx,override);
  if(id==='./NativeUpdates')return loadModule(path.resolve(path.dirname(filename),'NativeUpdates.tsx'),jsx);
  if(id==='./transport')return {createTransport:typeof transport==='function'?transport:async()=>transport};
  if(id==='./request-id')return {requestId:randomUUID};
  if(id==='@xterm/xterm')return {Terminal};
  if(id==='@xterm/addon-fit')return {FitAddon:class{proposeDimensions(){return hooks.dimensions?.() || null;}}};
  // Other sibling renderer modules (SessionSidebar, SendBar, session-groups) load as transpiled sources.
  for(const extension of ['.tsx','.ts']){const sibling=path.resolve(path.dirname(filename),id+extension);if(id.startsWith('./')&&fs.existsSync(sibling))return loadModule(sibling,jsx,override);}
  return fallback(id);
 };
 const exports=loadModule(filename,jsx,override);
 const component=exports.TerminalApp;
 if(!isComponent(component))throw TypeError(componentFile+' exports no component');
 return component;
}
test('actual App ignores a late list success after session → removed, retaining no dead pane',async t=>{
 const {Window}=await import('happy-dom');const w=new Window({url:'http://localhost/'});
 const restore=installGlobals(w);
 const {React,act,createRoot}=await react();
 const rt=await makeRuntime();
 const list=deferred<Response>();let state:((value:string)=>void)|undefined,delayList=false;
 const transport={identity:{appId:rt.instanceId,clientId:'ui',cwd:rt.profile},subscribe:(fn:Listener)=>rt.manager.subscribe(fn),close(){},onState(fn:(state:string)=>void){state=fn;fn('ready');return ()=>{};},async request(command:unknown){
  const result=await rt.manager.request('ui',command,'device');
  if(shape(Command,command).op==='list'&&delayList){list.snapshot=result;return list.promise;}
  return result;
 }};
 const App=loadApp(w,transport);const element=w.document.createElement('div');w.document.body.append(element);const root=createRoot(container(element));
 t.after(async()=>{await act(async()=>root.unmount());await rt.cleanup();await w.happyDOM.close();restore();});
 await act(async()=>{root.render(React.createElement(App));});
 let created:Response|undefined;
 await act(async()=>{created=await rt.command('extension','create',{requestId:'reply',cwd:rt.profile,title:'Reply'});});assert.equal(created?.ok,true);const session=shape(Created,created&&valueOf(created));
 assert.equal(element.querySelectorAll('.terminal-pane').length,1);
 await act(async()=>{delayList=true;invoke(state,'ready');await new Promise(r=>setImmediate(r));});
 assert.equal(shape(Listed,list.snapshot&&valueOf(list.snapshot)).sessions.length,1);
 await act(async()=>{await rt.command('second-client','stop',{sessionId:session.id,generation:session.generation,requestId:'stop'});});
 assert.equal(rt.manager.list().length,0);assert.equal(element.querySelectorAll('.terminal-pane').length,0);
 await act(async()=>{if(list.snapshot)list.resolve(list.snapshot);});
 assert.equal(element.querySelectorAll('.terminal-pane').length,0,'late list snapshot must not restore the removed pane');
 assert.equal(element.querySelector('select')===null,true,'no session <select>');assert.equal(element.querySelectorAll('.session-row').length,0);
});
test('native app views, operates and stops existing sessions without starting new ones',async t=>{
 const {Window}=await import('happy-dom');const w=new Window({url:'http://localhost/'});
 const restore=installGlobals(w);
 const {React,act,createRoot}=await react();const rt=await makeRuntime();
 const commands:Command[]=[],hooks:Hooks={dimensions:()=>null};Object.assign(w,{noscratch:{hide:async()=>{}}});
 const transport={identity:{appId:rt.instanceId,clientId:'native',cwd:rt.profile},subscribe:(fn:Listener)=>rt.manager.subscribe(fn),close(){},onState(fn:(state:string)=>void){fn('ready');return ()=>{};},request(command:unknown){commands.push(shape(Command,command));return rt.manager.request('native',command,'local-management');}};
 const App=loadApp(w,transport,hooks),element=w.document.createElement('div');w.document.body.append(element);const root=createRoot(container(element));
 t.after(async()=>{await act(async()=>root.unmount());await rt.cleanup();await w.happyDOM.close();restore();});
 await act(async()=>root.render(React.createElement(App)));
 assert.match(element.textContent,/Chrome拡張からLLMを起動できます/);
 assert.doesNotMatch(element.textContent,/ターミナルを開く|ターミナルを追加|作業フォルダーを選んで/);assert.equal(element.querySelector('form'),null);
 await act(async()=>{await rt.command('extension','create',{requestId:'existing',cwd:rt.profile,title:'Codex from extension'});});
 assert.equal(element.querySelectorAll('.terminal-pane').length,1);assert.equal(hooks.terminal?.textarea.readOnly,false);
 await act(async()=>{invoke(hooks.terminal?.intent);invoke(hooks.terminal?.data,'もう少し丁寧に');await new Promise(r=>setImmediate(r));});
 assert.ok(commands.some(c=>c.op==='input'&&c.data==='もう少し丁寧に'));
 assert.equal(rt.manager.list()[0].controller,'native');
 assert.equal(commands.some(c=>['create','reply-start'].includes(String(c.op))),false);
 assert.match(element.textContent,/接続済み/);assert.doesNotMatch(element.textContent,/閲覧中|Chrome拡張から操作/);
 const stop=[...element.querySelectorAll('button')].find(b=>b.textContent==='終了');assert.ok(stop);
 await act(async()=>stop.dispatchEvent(new w.MouseEvent('click',{bubbles:true})));
 assert.equal(rt.manager.list().length,0);assert.match(element.textContent,/Chrome拡張からLLMを起動できます/);
});
test('extension and native app hand control to whoever types last',async t=>{
 const rt=await makeRuntime();t.after(()=>rt.cleanup());
 const created=shape(Created,valueOf(await rt.command('extension','create',{requestId:'shared',cwd:rt.profile,title:'Shared'})));
 const target={appId:rt.instanceId,sessionId:created.id,generation:created.generation};
 const send=(client:string,command:object)=>rt.manager.request(client,{...target,...command},'device');
 await send('extension',{op:'input',data:'a'});assert.equal(rt.manager.list()[0].controller,'extension');
 await send('native',{op:'input',data:'b'});assert.equal(rt.manager.list()[0].controller,'native');
 const refused=await send('extension',{op:'resize',cols:80,rows:24});assert.equal(refused.ok,false);assert.equal(refused.ok?'':refused.code,'NOT_CONTROLLER');
 assert.equal((await send('native',{op:'resize',cols:120,rows:40})).ok,true);
 await send('extension',{op:'input',data:'c'});assert.equal(rt.manager.list()[0].controller,'extension');
});
function loadDesktopTransport(){
 const filename=path.resolve(__dirname,'../terminal/transport.ts');
 const loaded=loadModule(filename,{});
 return loaded.createTransport;
}
for(const initialState of ['disconnected','stopped','upgrade-required','auth-failed'])test(`actual desktop transport/App retains initial ${initialState} state and cleans up subscriptions`,async t=>{
 const {Window}=await import('happy-dom');const w=new Window({url:'http://localhost/'});
 const restore=installGlobals(w);
 const {React,act,createRoot}=await react();
 const rt=await makeRuntime();const created=await rt.command('cli','create',{requestId:'existing',cwd:rt.profile,title:'Recovered shared session'});assert.equal(created.ok,true);
 let listener:((state:unknown)=>void)|null|undefined,initializes=0,removed=0,disconnects=0;const commands:Command[]=[];
 const emit=(state:unknown)=>{if(!listener)throw TypeError('no state listener');listener(state);};
 Object.assign(w,{noscratch:{
  onState(fn:(state:unknown)=>void){listener=fn;return()=>{removed++;listener=null;};},
  async initialize(){initializes++;emit({state:initialState});throw Object.assign(Error('initial connection failed'),{code:initialState==='disconnected'?'CAPTURE_UNAVAILABLE':initialState==='stopped'?'STOPPED':initialState==='upgrade-required'?'UPGRADE_REQUIRED':'AUTH_FAILED'});},
  request(command:unknown){commands.push(shape(Command,command));return rt.manager.request('ui',command,'local-management');},
  subscribe:(fn:Listener)=>rt.manager.subscribe(fn),disconnect:async()=>{disconnects++;},hide:async()=>{},
 }});
 const App=loadApp(w,loadDesktopTransport()),element=w.document.createElement('div');w.document.body.append(element);const root=createRoot(container(element));let unmounted=false;
 t.after(async()=>{if(!unmounted)await act(async()=>root.unmount());await rt.cleanup();await w.happyDOM.close();restore();});
 await act(async()=>{root.render(React.createElement(App));});
 assert.equal(typeof listener,'function','initial failure must retain the state subscription');
 assert.equal(commands.length,0,'initial failure must not request a list with an empty identity');
 if(initialState==='disconnected'){
  await act(async()=>{emit({state:'ready',identity:{appId:rt.instanceId,clientId:'ui',cwd:rt.profile}});});
  assert.equal(commands.find(command=>command.op==='list')?.appId,rt.instanceId);
  assert.ok([...element.querySelectorAll('.session-row')].some(row=>row.textContent.includes('Recovered shared session')));
  assert.equal(element.querySelectorAll('.terminal-pane').length,1);
 }else{
  const text=initialState==='stopped'?'サーバー停止中':initialState==='upgrade-required'?'ランタイムの更新が必要':'認証エラー';
  assert.ok(element.textContent.includes(text));
 }
 assert.equal(initializes,1,'renderer must not retry or explicitly start a blocked service');
 await act(async()=>root.unmount());unmounted=true;assert.equal(removed,1);assert.equal(disconnects,1);assert.equal(listener,null);
});

test('hidden/reopened iframe never sends non-finite resize or resumes stale activation; input survives',async t=>{
 const {Window}=await import('happy-dom'),w=new Window({url:'http://localhost/'});
 let focused=true,shown=true,resizeCallback:(()=>void)|undefined;
 w.document.hasFocus=()=>focused;
 const restore=installGlobals(w,{ResizeObserver:class{constructor(fn:()=>void){resizeCallback=fn;}observe(){}disconnect(){}}});
 const {React,act,createRoot}=await react();
 const rt=await makeRuntime();const existing=await rt.command('setup','create',{requestId:'session',cwd:rt.profile,title:'Reopen fixture'});assert.equal(existing.ok,true);
 const commands:Command[]=[],control=deferred<void>();let hold=true,measured=false;
 const transport={identity:{appId:rt.instanceId,clientId:'ui',cwd:rt.profile},subscribe:(fn:Listener)=>rt.manager.subscribe(fn),close(){},onState(fn:(state:string)=>void){fn('ready');return()=>{};},async request(command:unknown){
  // Match the real encrypted JSON wire: NaN reaches the strict schema as null.
  const wire:unknown=JSON.parse(JSON.stringify(command));commands.push(shape(Command,wire));const result=await rt.manager.request('ui',wire,'device');
  if(shape(Command,command).op==='control'&&hold)await control.promise;
  return result;
 }};
 const hooks:Hooks={dimensions:()=>!shown?{cols:NaN,rows:NaN}:measured?null:(measured=true,{cols:88,rows:26})};
 const App=loadApp(w,transport,hooks),element=w.document.createElement('div');w.document.body.append(element);const root=createRoot(container(element));
 t.after(async()=>{await act(async()=>root.unmount());await rt.cleanup();await w.happyDOM.close();restore();});
 await act(async()=>root.render(React.createElement(App)));
 const screen=element.querySelector('.terminal-screen');assert.ok(screen);
 Object.defineProperty(screen,'getClientRects',{value:()=>shown?[{width:640,height:400}]:[],writable:true,enumerable:true,configurable:true});
 await act(async()=>{screen.dispatchEvent(new w.Event('wheel',{bubbles:true}));await new Promise(r=>setImmediate(r));});
 assert.ok(commands.some(c=>c.op==='control'));
 await act(async()=>{shown=false;focused=false;control.resolve();await new Promise(r=>setImmediate(r));});
 assert.equal(commands.filter(c=>c.op==='resize').length,0,'closing during control must not resize hidden iframe');
 await act(async()=>{hold=false;shown=true;focused=true;w.dispatchEvent(new w.Event('focus'));await new Promise(r=>setImmediate(r));});
 assert.ok(commands.some(c=>c.op==='resize'&&c.cols===88&&c.rows===26));
 // ResizeObserver can run while layout is temporarily unmeasurable even if focus
 // has not yet changed (the actual close race captured by the browser fixture).
 await act(async()=>{hooks.dimensions=()=>({cols:NaN,rows:NaN});invoke(resizeCallback);await new Promise(r=>setImmediate(r));});
 assert.equal(commands.some(c=>c.op==='resize'&&(!Number.isInteger(c.cols)||!Number.isInteger(c.rows))),false);
 assert.equal(element.querySelector('[role="alert"]'),null);
 await act(async()=>{invoke(hooks.terminal?.intent);invoke(hooks.terminal?.data,'reopened input');await new Promise(r=>setImmediate(r));});
 assert.ok(commands.some(c=>c.op==='input'&&c.data==='reopened input'));
 assert.equal(rt.manager.list()[0]?.id,shape(Created,valueOf(existing)).id);assert.equal(element.querySelector('[role="alert"]'),null);
});
test('blocked connection explains repair and requests nothing until ready',async t=>{
 const {Window}=await import('happy-dom'),w=new Window({url:'http://localhost/'});
 const restore=installGlobals(w);
 const {React,act,createRoot}=await react();let state:((value:string)=>void)|undefined;const commands:Command[]=[];
 const transport={identity:{appId:'fixture',clientId:'ui',cwd:'/tmp'},subscribe(){return()=>{};},close(){},onState(fn:(state:string)=>void){state=fn;fn('stopped');return()=>{};},async request(command:unknown){commands.push(shape(Command,command));return {ok:true,value:{appId:'fixture',sessions:[]}};}};
 const App=loadApp(w,transport),element=w.document.createElement('div');w.document.body.append(element);const root=createRoot(container(element));
 t.after(async()=>{await act(async()=>root.unmount());await w.happyDOM.close();restore();});
 await act(async()=>root.render(React.createElement(App)));
 for(const [value,text] of [['stopped','サーバーを起動'],['upgrade-required','拡張機能を更新'],['auth-failed','接続設定を修復']]){
  await act(async()=>invoke(state,value));assert(instance(element.querySelector('[role="status"]'),w.Element).textContent.includes(text));assert.equal(commands.length,0);
 }
 assert.equal([...element.querySelectorAll('button')].some(b=>b.textContent==='再接続'),false);
 await act(async()=>invoke(state,'ready'));assert.equal(element.querySelector('[role="status"]'),null);assert.equal(commands[0]?.op,'list');
});
const Sent=z.object({op:z.string(),sessionId:z.string().optional(),sendId:z.string().optional(),text:z.string().optional(),paths:z.array(z.string()).optional(),attachmentId:z.string().optional(),attachmentIds:z.array(z.string()).optional()});
type Sent=z.infer<typeof Sent>;
const replyMeta=(sessionId:string,provider:ReplyMeta['provider'],conversationLabel:string,llm:ReplyMeta['llm'],startedAt:number):ReplyMeta=>({sessionId,generation:'g',provider,workspaceName:'Acme 開発',conversationLabel,llm,startedAt});
const fakeSession=(id:string,state:Session['state']='running'):Session=>({id,generation:'g',title:'Codex · '+id,cwd:'/Users/me/Noscratch/acme',state,exitCode:state==='exited'?0:null,controller:null,cols:80,rows:24,sequence:0});
function hub(initial:{sessions:Session[];replies:ReplyMeta[];pending:PendingSend[]},answer:(command:Sent)=>Promise<Response>|null=()=>null){
 const listeners=new Set<Listener>(),commands:Sent[]=[];
 const transport={identity:{appId:'app',clientId:'native',cwd:'/tmp'},subscribe(fn:Listener){listeners.add(fn);return()=>{listeners.delete(fn);};},close(){},onState(fn:(state:string)=>void){fn('ready');return()=>{};},
  async request(raw:unknown):Promise<Response>{const command=shape(Sent,raw);commands.push(command);const answered=answer(command);if(answered)return answered;
   if(command.op==='list')return {ok:true,value:{appId:'app',sessions:initial.sessions}};
   if(command.op==='reply-list')return {ok:true,value:{replies:initial.replies,pending:initial.pending}};
   if(command.op==='attach'){const session=initial.sessions.find(s=>s.id===command.sessionId)??fakeSession(String(command.sessionId));return {ok:true,value:{mode:'snapshot',session,sequence:0,ansi:''}};}
   return {ok:true,value:null};}};
 return {transport,commands,emit(event:ServerEvent){for(const fn of listeners)fn(event);}};
}
async function mountNative(t:TestContext,state:ReturnType<typeof hub>,focusTab:(sessionId:string)=>Promise<Response>=async()=>({ok:true,value:null}),chooseFiles:()=>Promise<string[]>=async()=>[]){
 const {Window}=await import('happy-dom'),w=new Window({url:'http://localhost/'});
 const restore=installGlobals(w);const {React,act,createRoot}=await react();
 let select:((sessionId:string)=>void)|undefined;const focused:string[]=[];
 Object.assign(w,{noscratch:{hide:async()=>{},onSelect(fn:(sessionId:string)=>void){select=fn;return()=>{select=undefined;};},focusTab:(id:string)=>{focused.push(id);return focusTab(id);},chooseFiles,pathForFile:(file:{name:string})=>'/dropped/'+file.name}});
 const App=loadApp(w,state.transport,{dimensions:()=>null}),element=w.document.createElement('div');w.document.body.append(element);const root=createRoot(container(element));
 t.after(async()=>{await act(async()=>root.unmount());await w.happyDOM.close();restore();});
 await act(async()=>{root.render(React.createElement(App));await new Promise(r=>setImmediate(r));});
 const text=(selector:string)=>(element.querySelector(selector)?.textContent??'').replace(/\s+/g,' ').trim();
 const row=(id:string)=>instance(element.querySelector(`[data-session-id="${id}"]`),w.HTMLElement);
 const button=(label:string)=>instance([...element.querySelectorAll('button')].find(b=>b.textContent?.trim()===label),w.HTMLButtonElement);
 const click=async(target:InstanceType<typeof w.HTMLElement>)=>act(async()=>{target.dispatchEvent(new w.MouseEvent('click',{bubbles:true}));await new Promise(r=>setImmediate(r));});
 const type=async(value:string)=>act(async()=>{const area=instance(element.querySelector('textarea'),w.HTMLTextAreaElement);Reflect.get(Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype,'value')??{},'set')?.call(area,value);area.dispatchEvent(new w.Event('input',{bubbles:true}));});
 const commandEnter=async()=>act(async()=>{element.querySelector('textarea')?.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Enter',metaKey:true,bubbles:true}));await new Promise(r=>setImmediate(r));});
 return {w,act,element,text,row,button,click,type,commandEnter,focused,select:async(id:string)=>act(async()=>{invoke(select,id);await new Promise(r=>setImmediate(r));}),emit:async(event:ServerEvent)=>act(async()=>{state.emit(event);await new Promise(r=>setImmediate(r));})};
}
const minutesAgo=(n:number)=>Date.now()-n*60_000;
const waiting=(sessionId:string,provider:PendingSend['provider'],text:string,sendId='send-1'):PendingSend=>({sendId,sessionId,provider,toolName:provider+'_send',text,maxLength:provider==='x'?4000:40000,state:'waiting',createdAt:Date.now(),attachments:[],maxAttachments:provider==='slack'?10:0,maxAttachmentBytes:provider==='slack'?25*1024*1024:0});

test('native sidebar groups sessions by service, selects revealed sessions and explains a closed tab',async t=>{
 const state=hub({sessions:[fakeSession('s-general','exited'),fakeSession('s-design'),fakeSession('s-cw'),fakeSession('s-x')],
  replies:[replyMeta('s-general','slack','#general','codex',minutesAgo(20)),replyMeta('s-design','slack','#design','claude',minutesAgo(3)),replyMeta('s-cw','chatwork','制作チーム','codex',minutesAgo(8)),replyMeta('s-x','x','@nowly_demo','claude',minutesAgo(1))],
  pending:[waiting('s-design','slack','ありがとうございます。')]});
 const ui=await mountNative(t,state,async()=>({ok:false,code:'TAB_CLOSED',message:'closed'}));
 assert.equal(ui.element.querySelector('select')===null,true);assert.equal(ui.element.querySelector('.reply-context')===null,true);
 assert.deepEqual([...ui.element.querySelectorAll('.session-group-header')].map(h=>(h.textContent??'').replace(/\s+/g,'')),['Slack2','Chatwork1','Gmail0','X1','Teams0']);
 assert.deepEqual([...ui.element.querySelectorAll('.session-row')].map(r=>r.getAttribute('data-session-id')),['s-design','s-general','s-cw','s-x']);
 assert.match(ui.row('s-design').textContent??'',/#design.*送信待ち.*Claude Code.*3分前/);
 assert.match(ui.row('s-general').textContent??'',/#general.*Codex.*終了/);
 assert.equal(ui.text('.session-title'),'#design');assert.equal(ui.text('.llm-chip'),'Claude Code');
 await ui.select('s-cw');
 assert.equal(ui.text('.session-title'),'制作チーム');assert.equal(ui.text('.llm-chip'),'Codex');assert.equal(ui.row('s-cw').getAttribute('aria-current'),'true');
 await ui.click(ui.button('元のタブを開く'));
 assert.deepEqual(ui.focused,['s-cw']);
 assert.match(ui.element.textContent??'',/元のタブが閉じています。拡張のサイドパネルから会話を開き直してください。/);
 await ui.click(ui.row('s-x'));
 assert.equal(ui.text('.session-title'),'@nowly_demo');
 assert.ok(state.commands.some(c=>c.op==='release'&&c.sessionId==='s-cw'),'leaving a session releases control');
 // Main may reveal a reply before its session event reaches the renderer.
 await ui.select('s-new');
 await ui.emit({type:'session',session:fakeSession('s-new')});
 await ui.emit({type:'reply-meta',meta:replyMeta('s-new','gmail','見積もりのご相談','codex',Date.now())});
 assert.equal(ui.text('.session-title'),'見積もりのご相談');
 assert.match(ui.text('.session-group-header[data-group="gmail"]'),/Gmail\s*1/);
 await ui.emit({type:'removed',sessionId:'s-new',generation:'g',reason:'stopped'});
 assert.equal(ui.element.querySelector('[data-session-id="s-new"]')===null,true);
});

test('send bar confirms the edited text once with ⌘Enter and shows the result',async t=>{
 const confirm=deferred<Response>();
 const state=hub({sessions:[fakeSession('s1')],replies:[replyMeta('s1','slack','#design','claude',minutesAgo(2))],pending:[waiting('s1','slack','ありがとうございます。')]},c=>c.op==='pending-send-confirm'?confirm.promise:null);
 const ui=await mountNative(t,state);
 const area=instance(ui.element.querySelector('textarea[aria-label="送信する本文"]'),ui.w.HTMLTextAreaElement);
 assert.equal(area.value,'ありがとうございます。');assert.match(ui.text('.send-count'),/11 \/ 40000/);
 assert.match(ui.text('.send-bar'),/送信の確認.*#design/);
 await ui.type('直した本文');assert.match(ui.text('.send-count'),/5 \/ 40000/);
 await ui.commandEnter();await ui.commandEnter();
 assert.deepEqual(state.commands.filter(c=>c.op==='pending-send-confirm'),[{op:'pending-send-confirm',appId:'app',sessionId:'s1',sendId:'send-1',text:'直した本文',attachmentIds:[]}]);
 assert.equal(ui.button('送信').disabled,true,'a send under way cannot be pressed again');
 await ui.act(async()=>{confirm.resolve({ok:true,value:null});await new Promise(r=>setImmediate(r));});
 assert.match(ui.element.textContent??'',/送信しました/);
 await ui.emit({type:'pending-send',sessionId:'s1',send:null});
 await ui.emit({type:'send-result',sessionId:'s1',sendId:'send-1',ok:true,code:null});
 assert.equal(ui.element.querySelector('textarea')===null,true);assert.match(ui.element.textContent??'',/送信しました/);
 assert.equal(ui.row('s1').textContent?.includes('送信待ち'),false);
 // A new request replaces the old result; 取り消し cancels it.
 await ui.emit({type:'pending-send',sessionId:'s1',send:waiting('s1','slack','別の本文','send-2')});
 assert.doesNotMatch(ui.element.textContent??'',/送信しました/);assert.match(ui.row('s1').textContent??'',/送信待ち/);
 await ui.click(ui.button('取り消し'));
 assert.deepEqual(state.commands.filter(c=>c.op==='pending-send-cancel').map(c=>[c.sessionId,c.sendId]),[['s1','send-2']]);
});

test('send bar disappears when the selected session exits and the runtime discards its waiting send',async t=>{
 const state=hub({sessions:[fakeSession('s1')],replies:[replyMeta('s1','slack','#design','claude',minutesAgo(2))],pending:[waiting('s1','slack','ありがとうございます。')]});
 const ui=await mountNative(t,state);
 assert.equal(ui.element.querySelector('.send-bar')===null,false);
 // The runtime publishes the exited session and then discards the waiting send.
 await ui.emit({type:'session',session:fakeSession('s1','exited')});
 await ui.emit({type:'pending-send',sessionId:'s1',send:null});
 assert.equal(ui.element.querySelector('.send-bar')===null,true);
 assert.equal(ui.row('s1').textContent?.includes('送信待ち'),false);
 assert.equal(ui.text('.session-title'),'#design','the exited reply keeps its row and header');
});

test('send bar opens X compose, enforces the X limit and explains unknown outcomes',async t=>{
 const state=hub({sessions:[fakeSession('s-x')],replies:[replyMeta('s-x','x','@nowly_demo','claude',minutesAgo(1))],pending:[waiting('s-x','x','hello')]},c=>c.op==='pending-send-confirm'?Promise.resolve({ok:false,code:'OUTCOME_UNKNOWN',message:'unknown'}):null);
 const ui=await mountNative(t,state);
 const open=ui.button('Xの投稿画面を開く');assert.equal(open.disabled,false);
 await ui.type('a'.repeat(4001));assert.equal(open.disabled,true);assert.match(ui.text('.send-count'),/4001 \/ 4000/);
 await ui.type('   ');assert.equal(open.disabled,true,'empty text cannot be sent');
 assert.equal(state.commands.some(c=>c.op==='pending-send-confirm'),false);
 await ui.type('hello again');await ui.click(open);
 assert.match(ui.element.textContent??'',/送れたか分かりません。相手の画面で確認してください。自動では送り直しません。/);
 await ui.emit({type:'pending-send',sessionId:'s-x',send:null});
 await ui.emit({type:'send-result',sessionId:'s-x',sendId:'send-1',ok:false,code:'PROVIDER_FAILED'});
 assert.match(ui.element.textContent??'',/送れませんでした（PROVIDER_FAILED）/);
});

test('X compose success asks the user to press ポストする instead of reporting a send',async t=>{
 const xOpened='投稿画面を開きました。Xで内容を確認し「ポストする」を押してください。';
 const state=hub({sessions:[fakeSession('s-x')],replies:[replyMeta('s-x','x','@nowly_demo','claude',minutesAgo(1))],pending:[waiting('s-x','x','hello')]},c=>c.op==='pending-send-confirm'?Promise.resolve({ok:true,value:null}):null);
 const ui=await mountNative(t,state);
 await ui.click(ui.button('Xの投稿画面を開く'));
 assert.ok((ui.element.textContent??'').includes(xOpened));
 assert.doesNotMatch(ui.element.textContent??'',/送信しました/);
 // The runtime then drops the pending send and reports the result; the X wording stays.
 await ui.emit({type:'pending-send',sessionId:'s-x',send:null});
 await ui.emit({type:'send-result',sessionId:'s-x',sendId:'send-1',ok:true,code:null});
 assert.ok((ui.element.textContent??'').includes(xOpened));
 assert.doesNotMatch(ui.element.textContent??'',/送信しました/);
});
test('send bar puts the full-width text first and the actions below it',async t=>{
 const state=hub({sessions:[fakeSession('s1')],replies:[replyMeta('s1','slack','#design','claude',minutesAgo(2))],pending:[waiting('s1','slack','ありがとうございます。')]});
 const ui=await mountNative(t,state);
 const footer=ui.element.querySelector('.send-bar .send-footer');
 assert.ok(footer,'actions live in a footer row under the text');
 assert.ok(footer.querySelector('.send-hint'));
 assert.deepEqual([...footer.querySelectorAll('.send-actions button')].map(b=>b.textContent),['取り消し','送信']);
 assert.equal(ui.element.querySelector('.send-body .send-actions'),null,'the text keeps the full width');
});
test('a waiting send covers the terminal area while the terminal stays mounted at its size',async t=>{
 const state=hub({sessions:[fakeSession('s1')],replies:[replyMeta('s1','slack','#design','claude',minutesAgo(2))],pending:[waiting('s1','slack','ありがとうございます。')]});
 const ui=await mountNative(t,state);
 const area=ui.element.querySelector('.terminal-area');
 assert.ok(area?.querySelector(':scope > .send-bar'),'the confirmation is drawn over the terminal area');
 assert.ok(area?.querySelector('.terminal-pane'),'the terminal is not unmounted (no PTY resize, output kept)');
 assert.equal(area?.querySelector('.terminal-pane')?.hasAttribute('inert'),true,'the covered terminal cannot be reached with Tab or typed into');
 await ui.click(ui.button('取り消し'));
 await ui.emit({type:'pending-send',sessionId:'s1',send:null});
 assert.equal(ui.element.querySelector('.send-bar'),null,'the terminal shows again after cancelling');
 assert.equal(ui.element.querySelector('.terminal-pane')?.hasAttribute('inert'),false,'the terminal is usable again');
});
test('a waiting send focuses the panel, not the editable message, so typing in flight changes neither the terminal nor the message',async t=>{
 const state=hub({sessions:[fakeSession('s1')],replies:[replyMeta('s1','slack','#design','claude',minutesAgo(2))],pending:[waiting('s1','slack','ありがとうございます。')]});
 const ui=await mountNative(t,state);
 const panel=ui.element.querySelector('section.send-bar'),field=ui.element.querySelector('textarea[aria-label="送信する本文"]');
 // Compare by identity: a failing deep diff of DOM nodes exhausts memory.
 assert.ok(ui.w.document.activeElement===panel,'the panel has focus');
 assert.ok(ui.w.document.activeElement!==field,'the message field does not take stray keystrokes');
 assert.equal(panel?.getAttribute('tabindex'),'-1');
 assert.ok(panel?.getAttribute('aria-labelledby'),'the panel is announced by its heading');
});
test('⌘Enter on the focused panel sends and Esc cancels',async t=>{
 const state=hub({sessions:[fakeSession('s1')],replies:[replyMeta('s1','slack','#design','claude',minutesAgo(2))],pending:[waiting('s1','slack','ありがとうございます。')]});
 const ui=await mountNative(t,state);
 const panel=ui.element.querySelector('section.send-bar');
 await ui.act(async()=>{panel?.dispatchEvent(new ui.w.KeyboardEvent('keydown',{key:'Escape',isComposing:true,bubbles:true}));await new Promise(r=>setImmediate(r));});
 assert.deepEqual(state.commands.filter(c=>c.op==='pending-send-cancel'),[],'Esc during conversion does not cancel');
 await ui.act(async()=>{panel?.dispatchEvent(new ui.w.KeyboardEvent('keydown',{key:'Enter',metaKey:true,bubbles:true}));await new Promise(r=>setImmediate(r));});
 assert.equal(state.commands.filter(c=>c.op==='pending-send-confirm').length,1,'⌘Enter sends');
});
test('a second Esc or 取り消し while a cancel is in flight sends only one cancel',async t=>{
 const state=hub({sessions:[fakeSession('s1')],replies:[replyMeta('s1','slack','#design','claude',minutesAgo(2))],pending:[waiting('s1','slack','ありがとうございます。')]});
 const ui=await mountNative(t,state);
 const panel=ui.element.querySelector('section.send-bar');
 await ui.act(async()=>{panel?.dispatchEvent(new ui.w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));panel?.dispatchEvent(new ui.w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await new Promise(r=>setImmediate(r));});
 assert.equal(state.commands.filter(c=>c.op==='pending-send-cancel').length,1);
});
test('Esc on the panel cancels the waiting send',async t=>{
 const state=hub({sessions:[fakeSession('s1')],replies:[replyMeta('s1','slack','#design','claude',minutesAgo(2))],pending:[waiting('s1','slack','ありがとうございます。')]});
 const ui=await mountNative(t,state);
 await ui.act(async()=>{ui.element.querySelector('section.send-bar')?.dispatchEvent(new ui.w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await new Promise(r=>setImmediate(r));});
 assert.equal(state.commands.filter(c=>c.op==='pending-send-cancel').length,1);
});
test('⌘Enter while Japanese input is still converting does not send',async t=>{
 const state=hub({sessions:[fakeSession('s1')],replies:[replyMeta('s1','slack','#design','claude',minutesAgo(2))],pending:[waiting('s1','slack','ありがとうございます。')]});
 const ui=await mountNative(t,state);
 await ui.act(async()=>{ui.element.querySelector('textarea')?.dispatchEvent(new ui.w.KeyboardEvent('keydown',{key:'Enter',metaKey:true,isComposing:true,bubbles:true}));await new Promise(r=>setImmediate(r));});
 assert.deepEqual(state.commands.filter(c=>c.op==='pending-send-confirm'),[]);
});

const attachment=(attachmentId:string,name:string,size:number,source:'llm'|'user'='user')=>({attachmentId,name,path:'/Users/demo/work/'+name,size,source});
test('send bar shows files as chips, adds, drops and removes them, and sends with the files it showed',async t=>{
 const withFile={...waiting('s1','slack',''),attachments:[attachment('file-1','障害報告.pdf',2_200_000,'llm')]};
 const state=hub({sessions:[fakeSession('s1')],replies:[replyMeta('s1','slack','#design','claude',minutesAgo(2))],pending:[withFile]},
  c=>c.op==='pending-send-attach'&&Array.isArray(c.paths)&&c.paths[0]==='/big.mov'?Promise.resolve({ok:false,code:'ATTACHMENT_TOO_LARGE',message:'添付は合計25MBまでです。'}):null);
 const chosen:string[][]=[[ '/Users/demo/work/log.txt' ],['/big.mov']];
 const ui=await mountNative(t,state,undefined,async()=>chosen.shift()??[]);
 const chip=instance(ui.element.querySelector('.attachment-chip'),ui.w.HTMLElement);
 assert.match(chip.textContent??'',/障害報告\.pdf/);assert.match(chip.textContent??'',/2\.1 MB/);assert.match(chip.textContent??'',/\/Users\/demo\/work\/障害報告\.pdf/);assert.match(chip.textContent??'',/LLM/);
 assert.match(ui.text('.attachment-total'),/1 ファイル · 2\.1 MB \/ 25 MB/);
 assert.equal(ui.button('送信').disabled,false,'files alone can be sent');
 await ui.click(ui.button('ファイルを追加'));
 assert.deepEqual(state.commands.filter(c=>c.op==='pending-send-attach').map(c=>c.paths),[['/Users/demo/work/log.txt']]);
 await ui.click(ui.button('ファイルを追加'));
 assert.match(ui.text('.attachment-error'),/添付は合計25MBまでです。/);
 // Drop: the file's path comes from the preload bridge.
 await ui.act(async()=>{const bar=instance(ui.element.querySelector('.send-bar'),ui.w.HTMLElement);const drop=new ui.w.Event('drop',{bubbles:true,cancelable:true});Object.defineProperty(drop,'dataTransfer',{value:{files:[{name:'shot.png'}],types:['Files']}});bar.dispatchEvent(drop);await new Promise(r=>setImmediate(r));});
 assert.deepEqual(state.commands.filter(c=>c.op==='pending-send-attach').map(c=>c.paths).at(-1),['/dropped/shot.png']);
 await ui.click(instance(ui.element.querySelector('button[aria-label="障害報告.pdf を外す"]'),ui.w.HTMLButtonElement));
 assert.deepEqual(state.commands.filter(c=>c.op==='pending-send-detach').map(c=>c.attachmentId),['file-1']);
 await ui.click(ui.button('送信'));
 assert.deepEqual(state.commands.filter(c=>c.op==='pending-send-confirm'),[{op:'pending-send-confirm',appId:'app',sessionId:'s1',sendId:'send-1',text:'',attachmentIds:['file-1']}]);
});
test('send bar explains that services other than Slack cannot attach yet',async t=>{
 const state=hub({sessions:[fakeSession('s-x')],replies:[replyMeta('s-x','x','@nowly_demo','claude',minutesAgo(1))],pending:[waiting('s-x','x','hello')]});
 const ui=await mountNative(t,state);
 assert.equal(ui.button('ファイルを追加').disabled,true);
 assert.match(ui.text('.attachment-note'),/X ではまだ添付できません/);
 assert.equal(ui.element.querySelector('.attachment-total'),null);
 await ui.type('');assert.equal(ui.button('Xの投稿画面を開く').disabled,true,'empty text without files cannot be sent');
});
test('a file send that failed before anything was posted keeps the panel and says it can be sent again',async t=>{
 const withFile={...waiting('s1','slack','本文'),attachments:[attachment('file-1','a.pdf',1000)]};
 const state=hub({sessions:[fakeSession('s1')],replies:[replyMeta('s1','slack','#design','claude',minutesAgo(2))],pending:[withFile]},c=>c.op==='pending-send-confirm'?Promise.resolve({ok:false,code:'UPLOAD_FAILED',message:'x'}):null);
 const ui=await mountNative(t,state);
 await ui.click(ui.button('送信'));
 assert.match(ui.text('.send-bar'),/何も送られていません。もう一度「送信」を押せます。/);
 assert.equal(ui.element.querySelector('.attachment-chip')===null,false);
 assert.equal(ui.button('送信').disabled,false);
});
test('after a restart the app says how many replies came back, marks their rows and lets the notice be closed',async t=>{
 const resumed=(id:string,label:string)=>({...replyMeta(id,'slack',label,'claude',minutesAgo(12)),resumedAt:Date.now()});
 const state=hub({sessions:[fakeSession('s-design'),fakeSession('s-sales'),fakeSession('s-new')],replies:[resumed('s-design','#design'),resumed('s-sales','#sales'),replyMeta('s-new','slack','#new','codex',minutesAgo(1))],pending:[]});
 const ui=await mountNative(t,state);
 assert.equal(ui.text('.resumed-notice span'),'サーバーの再起動前の返信 2 件を続きから再開しました');
 assert.match(ui.row('s-design').textContent??'',/#design.*Claude Code · 再開 · 12分前/);
 assert.doesNotMatch(ui.row('s-new').textContent??'',/再開/);
 await ui.click(instance(ui.element.querySelector('.resumed-notice button'),ui.w.HTMLButtonElement));
 assert.equal(ui.element.querySelector('.resumed-notice'),null);
});

test('a knowledge entry waits as 保存待ち and is confirmed with 保存, without files',async t=>{
 const confirm=deferred<Response>();
 const knowledge:PendingSend={sendId:'save-1',sessionId:'k1',provider:'slack',toolName:'knowledge__save',text:'リリース手順',maxLength:32000,state:'waiting',createdAt:Date.now(),attachments:[],maxAttachments:0,maxAttachmentBytes:0};
 const state=hub({sessions:[fakeSession('k1')],replies:[{...replyMeta('k1','slack','#design','claude',minutesAgo(2)),purpose:'knowledge'}],pending:[knowledge]},c=>c.op==='pending-send-confirm'?confirm.promise:null);
 const ui=await mountNative(t,state);
 assert.match(ui.row('k1').textContent??'',/保存待ち/);assert.doesNotMatch(ui.row('k1').textContent??'',/送信待ち/);
 assert.match(ui.text('.send-bar'),/ナレッジの保存.*#design/);assert.doesNotMatch(ui.text('.send-bar'),/送信/);
 assert.match(ui.text('.send-count'),/6 \/ 32000/);
 assert.equal(ui.element.querySelector('.attachment-bar'),null);
 assert.match(ui.text('.send-hint'),/⌘Enterで保存/);
 await ui.type('リリース手順\n補足');await ui.commandEnter();
 assert.deepEqual(state.commands.filter(c=>c.op==='pending-send-confirm').map(c=>c.text),['リリース手順\n補足']);
 // The service reports the result first; the confirm response must not overwrite it.
 await ui.emit({type:'send-result',sessionId:'k1',sendId:'save-1',ok:true,code:'KNOWLEDGE_EXISTS'});
 await ui.act(async()=>{confirm.resolve({ok:true,value:null});await new Promise(r=>setImmediate(r));});
 await ui.emit({type:'pending-send',sessionId:'k1',send:null});
 assert.match(ui.element.textContent??'',/保存済みのナレッジです/);
 assert.equal([...ui.element.querySelectorAll('button')].some(b=>b.textContent?.trim()==='保存'),false,'the panel closed');
});
