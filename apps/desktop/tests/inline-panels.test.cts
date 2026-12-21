import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, webcrypto } from 'node:crypto';
import { z } from 'zod';
import { contentScriptSource } from '../../browser-extension/terminal/content-scripts.cjs';
import { callable, globalValue, instance, shape, toCallable } from './helpers/typed-loaders-a.cjs';
// Messages sent by the status chip content script, the controller it exposes and its card states
// are validated where these tests read them.
const Message=z.object({type:z.string(),panelId:z.unknown().optional(),key:z.unknown().optional(),context:z.object({messageTs:z.unknown().optional()}).optional(),knowledge:z.object({excerpt:z.string()}).optional(),explore:z.boolean().optional()});
type Message=z.infer<typeof Message>;
const messageTs=(m:Message)=>shape(z.object({messageTs:z.unknown().optional()}),m.context).messageTs;
const Panels=z.object({create:callable});
const Controller=z.object({start:callable,dispose:callable,reconcile:callable,cardStates:callable,handleMessage:callable});
const CardStates=z.array(z.object({view:z.unknown().optional(),panelId:z.unknown().optional(),key:z.unknown().optional()}));
type Intercept=(m:Message)=>unknown;
async function fixture(t:TestContext,{directory=[]}:{directory?:unknown[]}={}){const {Window}=await import('happy-dom'),w=new Window({url:'https://app.slack.com/client/T123456/C123456'});t.after(()=>w.happyDOM.close());Object.defineProperty(w,'crypto',{value:webcrypto});
 type Root=ReturnType<typeof attach>;
 const shadows=new WeakMap<object,Root>(),clicks=new WeakMap<object,unknown>();const attach=w.HTMLElement.prototype.attachShadow,listen=w.HTMLElement.prototype.addEventListener;w.HTMLElement.prototype.attachShadow=function(options){const root=attach.call(this,options);shadows.set(this,root);return root;};w.HTMLElement.prototype.addEventListener=function(type,fn,...rest){if(type==='click')clicks.set(this,fn);return listen.call(this,type,fn,...rest);};
 type Row=InstanceType<typeof w.HTMLElement>;
 const make=(id:string)=>{const row=w.document.createElement('article');row.className='message';row.dataset.id=id;row.innerHTML='<div class="avatar">A</div><div class="body"><div class="text">Message '+id+'</div></div>';return row;};const a=make('1710000000.000001'),b=make('1710000001.000001');w.document.body.append(a,b);
 const identity=(row:Row)=>({provider:'slack',workspaceId:'T123456',channelId:w.location.pathname.split('/')[3]||'C123456',threadTs:row.dataset.id,messageTs:row.dataset.id});const adapter={rows:'.message',identity,selection:(row:Row)=>[w.location.pathname,row.dataset.id],read:(row:Row)=>({ts:row.dataset.id,text:instance(row.querySelector('.text'),w.Element).textContent,author:'A'}),anchor:(row:Row)=>row.querySelector('.body'),capture:async(row:Row,current:()=>boolean)=>{assert(current());return {...identity(row),provider:undefined,workspaceName:'Fixture',messages:[adapter.read(row)],completeness:'partial',note:''};}};
 const calls:Message[]=[];let intercept:Intercept|undefined;const send=async(raw:unknown)=>{const m=shape(Message,raw);calls.push(m);if(intercept){const result=await intercept(m);if(result!==undefined)return result;}if(m.type==='setup:reply')return {status:'ready'};if(m.type==='inline:list')return directory;if(m.type==='reply:capture')return {captureId:randomUUID()};if(m.type==='inline:open')return {status:'ready',panelId:m.panelId,key:String(messageTs(m))+(m.knowledge?'#knowledge':''),sessionId:'session-'+String(messageTs(m)),generation:'generation'};if(m.type==='inline:reveal')return {status:'revealed'};return {status:'closed'};};
 for(const name of ['reply-preparation.js','inline-panels.js'] as const)w.eval(contentScriptSource(name));
 const c=shape(Controller,shape(Panels,globalValue(w,'noscratchInlinePanels')).create({adapter:()=>adapter,send}));t.after(()=>c.dispose());await c.start();
 const click=async(element:object|null|undefined)=>{const fn=element?clicks.get(element):undefined;assert(fn,'button click handler exists');await toCallable(fn)({isTrusted:true,stopPropagation(){}});};
 const reply=(row:Row)=>row.querySelector('[data-slack-codex-reply]');const bookmark=(row:Row)=>row.querySelector('[data-noscratch-knowledge]');const host=(row:Row)=>row.querySelector('[data-noscratch-inline]');
 const shadow=(row:Row)=>{const element=host(row),root=element?shadows.get(element):undefined;if(!root)throw TypeError('inline card has no shadow root');return root;};
 return {w,c,a,b,make,calls,click,reply,bookmark,host,setInterceptor:(fn:Intercept)=>intercept=fn,shadow,shadows,cardStates:()=>shape(CardStates,c.cardStates()),element:(value:unknown)=>instance(value,w.HTMLElement)};}
const chipButton=(root:{querySelectorAll:(selector:string)=>Iterable<{textContent:string}>},label:string)=>[...root.querySelectorAll('button')].find(b=>b.textContent===label);
test('reply shows a chip under its own message; each message keeps its own reply and none stops another',async t=>{
 const h=await fixture(t);await h.click(h.reply(h.a));const first=h.host(h.a);assert(first);assert.equal(first.parentElement,h.a.querySelector('.body'));assert.notEqual(h.element(first).style.position,'fixed');
 await h.click(h.reply(h.b));assert(h.host(h.b));assert.match(h.shadow(h.a).textContent,/Noscratch で対話中/);assert.match(h.shadow(h.b).textContent,/Noscratch で対話中/);
 assert.equal(h.calls.filter(m=>m.type==='inline:open').length,2);assert.equal(h.calls.filter(m=>m.type==='inline:end').length,0);
});
test('recycled message row cannot retain another message chip; a returning message gets its chip back without launching',async t=>{
 const h=await fixture(t);await h.click(h.reply(h.a));const state=h.cardStates()[0];h.a.remove();await h.c.reconcile();assert.equal(h.cardStates()[0]?.view,'detached');
 const replacement=h.make('1710000000.000001');h.w.document.body.append(replacement);await h.c.reconcile();assert(h.host(replacement));assert.match(h.shadow(replacement).textContent,/Noscratch で対話中/);assert.equal(h.calls.filter(m=>m.type==='inline:open').length,1);
 replacement.dataset.id='1710000002.000001';instance(replacement.querySelector('.text'),h.w.Element).textContent='Different target';await h.c.reconcile();assert.equal(!!h.host(replacement),false);assert.equal(h.cardStates().find(s=>s.panelId===state?.panelId)?.view,'detached');
});
test('forged clicks never launch and the chip carries no capture or credential',async t=>{
 const h=await fixture(t);const button=h.reply(h.a);h.element(button).click();await new Promise(r=>setImmediate(r));assert.equal(h.calls.filter(m=>m.type==='inline:open').length,0);
 await h.click(button);assert.doesNotMatch(instance(h.host(h.a),h.w.Element).outerHTML,/token|captureId|private-device/);
 const reveal=chipButton(h.shadow(h.a),'アプリで開く');h.element(reveal).click();await new Promise(r=>setImmediate(r));assert.equal(h.calls.filter(m=>m.type==='inline:reveal').length,0);
});
test('a message that leaves the page while starting drops its unstarted chip',async t=>{
 const h=await fixture(t);type Ack={status:string;key:string};let resolve=(_value:Ack)=>{};const wait=new Promise<Ack>(r=>resolve=r);h.setInterceptor(m=>m.type==='inline:open'?wait:undefined);
 const a=h.click(h.reply(h.a));for(let i=0;i<20&&!h.calls.some(m=>m.type==='inline:open');i++)await new Promise(r=>setImmediate(r));assert.match(h.shadow(h.a).textContent,/起動中/);
 h.a.remove();await h.c.reconcile();resolve({status:'ready',key:'late-key'});await a;
 assert.equal(h.cardStates().length,0);assert.equal(h.calls.filter(m=>m.type==='inline:open').length,1);
});
test('saved descriptor absent at load is retained until its virtual message appears, without launching',async t=>{
 const descriptor={key:'saved-C',provider:'slack',workspaceId:'T123456',channelId:'C123456',threadTs:'1710000002.000001',messageTs:'1710000002.000001'};
 const h=await fixture(t,{directory:[descriptor]});const c=h.make(descriptor.messageTs);h.w.document.body.append(c);await h.c.reconcile();
 assert.equal(!!h.host(c),true);assert.equal(h.cardStates().find(s=>s.key===descriptor.key)?.view,'running');assert.match(h.shadow(c).textContent,/Noscratch で対話中/);assert.equal(h.calls.filter(m=>m.type==='inline:open').length,0);
});
test('navigation fetches existing-session directory for the new room/channel without launching',async t=>{
 const h=await fixture(t);const descriptor={key:'saved-other',provider:'slack',workspaceId:'T123456',channelId:'C654321',threadTs:'1710000003.000001',messageTs:'1710000003.000001'};
 h.setInterceptor(m=>m.type==='inline:list'?[descriptor]:undefined);h.w.history.replaceState(null,'','/client/T123456/C654321');const c=h.make(descriptor.messageTs);h.w.document.body.append(c);await h.c.reconcile();assert.equal(!!h.host(c),true);assert.equal(h.calls.filter(m=>m.type==='inline:open').length,0);
});
test('old-generation status cannot end a newly opened reply for the same message',async t=>{
 const h=await fixture(t);await h.click(h.reply(h.a));const key=h.cardStates()[0]?.key;
 h.c.handleMessage({type:'inline:session-status',key,sessionId:'old-session',generation:'old-generation',state:'stopped'});assert.match(h.shadow(h.a).textContent,/Noscratch で対話中/);
 h.c.handleMessage({type:'inline:session-status',key,sessionId:'session-'+String(key),generation:'generation',state:'stopped'});assert.match(h.shadow(h.a).textContent,/終了済み/);assert.equal(h.cardStates()[0]?.view,'ended');
});
test('a failed start shows why in the chip and the reply button can start again',async t=>{
 const h=await fixture(t);h.setInterceptor(m=>m.type==='inline:open'?{status:'error',message:'LLMを起動できませんでした。'}:undefined);
 await h.click(h.reply(h.a));assert.match(h.shadow(h.a).textContent,/起動できませんでした/);assert.ok(chipButton(h.shadow(h.a),'終了')===undefined||instance(chipButton(h.shadow(h.a),'終了'),h.w.HTMLElement).hidden);
 h.setInterceptor(()=>undefined);await h.click(h.reply(h.a));assert.match(h.shadow(h.a).textContent,/Noscratch で対話中/);assert.equal(h.calls.filter(m=>m.type==='inline:open').length,2);
});
test('unfinished setup stops before conversation capture or launch and shows resumable instructions',async t=>{
 const h=await fixture(t);h.setInterceptor(m=>m.type==='setup:reply'?{status:'setup-required',code:'SETUP_REQUIRED',error:'初期設定の続きを完了してください。'}:undefined);
 await h.click(h.reply(h.a));assert.equal(h.calls.filter(m=>m.type==='reply:capture'||m.type==='inline:open').length,0);assert.match(h.shadow(h.a).textContent,/初期設定の続きを/);assert.equal(instance(h.reply(h.a),h.w.Element).getAttribute('aria-label'),'自分のLLMで安全に送信');
});
test('inline:refresh asks the background for this page\'s replies again and shows a rebound card',async t=>{
 const h=await fixture(t);const listed=()=>h.calls.filter(m=>m.type==='inline:list').length;const before=listed();
 h.setInterceptor(m=>m.type==='inline:list'?[{key:'rebound',provider:'slack',workspaceId:'T123456',channelId:'C123456',threadTs:'1710000000.000001',messageTs:'1710000000.000001',sessionId:'s0',generation:'gen-s0'}]:undefined);
 assert.equal(JSON.stringify(h.c.handleMessage({type:'inline:refresh'})),'{"ok":true}');
 await new Promise(r=>setTimeout(r,50));await h.c.reconcile();
 assert.equal(listed(),before+1);assert(h.host(h.a),'the rebound reply gets its card back under its message');
});
test('status chip shows running state and reveals in app',async t=>{
 const h=await fixture(t);let reveal={status:'revealed'};h.setInterceptor(m=>m.type==='inline:reveal'?reveal:undefined);
 await h.click(h.reply(h.a));assert.match(h.shadow(h.a).textContent,/Noscratch で対話中/);
 await h.click(chipButton(h.shadow(h.a),'アプリで開く'));
 const sent=h.calls.filter(m=>m.type==='inline:reveal');assert.equal(sent.length,1);assert.equal(sent[0]?.key,h.cardStates()[0]?.key);assert.equal(h.calls.some(m=>m.type==='inline:end'),false);
 // An older runtime answers reply-reveal with INVALID_REQUEST; the background reports it as upgrade-required.
 reveal={status:'upgrade-required'};await h.click(chipButton(h.shadow(h.a),'アプリで開く'));assert.match(h.shadow(h.a).textContent,/アプリの更新が必要/);
 await h.click(chipButton(h.shadow(h.a),'終了'));assert.equal(h.calls.filter(m=>m.type==='inline:end').length,1);assert.match(h.shadow(h.a).textContent,/終了済み/);
 assert.ok(chipButton(h.shadow(h.a),'アプリで開く')===undefined||instance(chipButton(h.shadow(h.a),'アプリで開く'),h.w.HTMLElement).hidden);
});
test('no iframe is created for a started reply',async t=>{
 const h=await fixture(t);await h.click(h.reply(h.a));
 assert.ok(h.shadow(h.a).querySelector('iframe')===null);assert.ok(h.w.document.querySelector('iframe')===null);
 // Clicking the reply button again brings the running reply forward in the app instead of opening a terminal.
 await h.click(h.reply(h.a));assert.ok(h.shadow(h.a).querySelector('iframe')===null);
 assert.equal(h.calls.filter(m=>m.type==='inline:open').length,1);assert.equal(h.calls.filter(m=>m.type==='inline:reveal').length,1);assert.equal(h.calls.some(m=>m.type==='inline:restore'),false);
});

test('the reply button is an icon named for screen readers, and each message has one bookmark',async t=>{
 const h=await fixture(t);
 for(const row of [h.a,h.b]){
  const button=instance(h.reply(row),h.w.Element);
  assert.equal(button.textContent,'');assert.equal(button.getAttribute('aria-label'),'自分のLLMで安全に送信');assert.equal(button.getAttribute('title'),'自分のLLMで安全に送信');assert.ok(button.querySelector('svg'));
  assert.equal(row.querySelectorAll('[data-noscratch-knowledge]').length,1);
  const mark=instance(h.bookmark(row),h.w.Element);assert.equal(mark.getAttribute('aria-label'),'Noscratchのナレッジに保存（LLM と補足）');assert.ok(mark.querySelector('svg'));
 }
 await h.c.reconcile();assert.equal(h.a.querySelectorAll('[data-noscratch-knowledge]').length,1,'decorating again adds no second bookmark');
});
test('the bookmark starts a knowledge LLM with the message, beside the reply chip of the same message',async t=>{
 const h=await fixture(t);
 const down=new h.w.MouseEvent('mousedown',{bubbles:true,cancelable:true});instance(h.bookmark(h.a),h.w.Element).dispatchEvent(down);assert.equal(down.defaultPrevented,true,'pressing keeps the page selection');
 await h.click(h.reply(h.a));await h.click(h.bookmark(h.a));
 const opens=h.calls.filter(m=>m.type==='inline:open');assert.equal(opens.length,2);
 assert.equal(opens[0]?.knowledge,undefined);assert.equal(opens[1]?.knowledge?.excerpt,'Message 1710000000.000001');
 const hosts=[...h.a.querySelectorAll('[data-noscratch-inline]')];assert.equal(hosts.length,2);
 const texts=hosts.map(host=>{const root=h.shadows.get(host);return root?root.textContent:'';});
 assert.ok(texts.some(text=>/Noscratch で対話中/.test(text)));assert.ok(texts.some(text=>/ナレッジを作成中/.test(text)));
 await h.click(h.bookmark(h.a));assert.equal(h.calls.filter(m=>m.type==='inline:open').length,2,'a running knowledge LLM is brought forward');
});
test('a selection inside the message becomes the excerpt; one outside it is ignored',async t=>{
 const h=await fixture(t);
 // The selection lies in message A; message B's bookmark ignores it and takes B whole.
 const inside=instance(h.a.querySelector('.text'),h.w.Element).firstChild;
 Object.defineProperty(h.w,'getSelection',{configurable:true,value:()=>({isCollapsed:false,anchorNode:inside,focusNode:inside,toString:()=>'  選んだ部分 '})});
 await h.click(h.bookmark(h.a));await h.click(h.bookmark(h.b));
 assert.deepEqual(h.calls.filter(m=>m.type==='inline:open').map(m=>m.knowledge?.excerpt),['選んだ部分','Message 1710000001.000001']);
});
// The runtime counts 32,000 UTF-16 units; an emoji is two. The excerpt is cut to fit, never mid-emoji.
test('a long selection with emoji is cut to the runtime limit without splitting an emoji',async t=>{
 const h=await fixture(t);const inside=instance(h.a.querySelector('.text'),h.w.Element).firstChild;
 const text='a'+'😀'.repeat(20000);
 Object.defineProperty(h.w,'getSelection',{configurable:true,value:()=>({isCollapsed:false,anchorNode:inside,focusNode:inside,toString:()=>text})});
 await h.click(h.bookmark(h.a));
 const excerpt=z.string().parse(h.calls.find(m=>m.type==='inline:open')?.knowledge?.excerpt);
 assert.equal(excerpt.length,31999);assert.ok(excerpt.endsWith('😀'));
});
test('a forged bookmark click starts nothing',async t=>{
 const h=await fixture(t);h.element(h.bookmark(h.a)).click();await new Promise(r=>setImmediate(r));assert.equal(h.calls.filter(m=>m.type==='inline:open').length,0);
});

test('each message has one explore button between the reply and the bookmark, named for screen readers',async t=>{
 const h=await fixture(t);
 for(const row of [h.a,h.b]){
  assert.equal(row.querySelectorAll('[data-noscratch-explore]').length,1);
  const button=instance(row.querySelector('[data-noscratch-explore]'),h.w.Element);
  assert.equal(button.textContent,'');assert.equal(button.getAttribute('aria-label'),'ナレッジを探して自分のLLMで返信');assert.equal(button.getAttribute('title'),'ナレッジを探して自分のLLMで返信');assert.ok(button.querySelector('svg'));
  const order=[...row.querySelectorAll('[data-slack-codex-reply],[data-noscratch-explore],[data-noscratch-knowledge]')].map(b=>b.hasAttribute('data-slack-codex-reply')?'reply':b.hasAttribute('data-noscratch-explore')?'explore':'bookmark');
  assert.deepEqual(order,['reply','explore','bookmark']);
 }
 await h.c.reconcile();assert.equal(h.a.querySelectorAll('[data-noscratch-explore]').length,1,'decorating again adds no second explore button');
});
test('the explore button starts the message reply with explore, and a running reply is brought forward instead',async t=>{
 const h=await fixture(t);
 const explore=(row:typeof h.a)=>row.querySelector('[data-noscratch-explore]');
 await h.click(explore(h.a));
 const opens=h.calls.filter(m=>m.type==='inline:open');assert.equal(opens.length,1);assert.equal(opens[0]?.explore,true);assert.equal(opens[0]?.knowledge,undefined);
 assert.equal(h.a.querySelectorAll('[data-noscratch-inline]').length,1);
 await h.click(h.reply(h.a));await h.click(explore(h.a));
 assert.equal(h.calls.filter(m=>m.type==='inline:open').length,1,'the explore reply shares the message reply slot');
 assert.equal(h.calls.filter(m=>m.type==='inline:reveal').length,2);
});
