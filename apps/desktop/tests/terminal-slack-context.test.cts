import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { Window } from 'happy-dom';
import { z } from 'zod';
import { ReplyContext } from '@slack-terminal/runtime/reply-contracts';
import { contentScriptSource } from '../../browser-extension/terminal/content-scripts.cjs';
import { callable, globalValue, instance, shape } from './helpers/typed-loaders-a.cjs';
const source = contentScriptSource('slack-context.js');
const ts='1720000000.000001';
// The content script's global and its results are validated where the tests read them.
const SlackCapture=z.object({capture:callable,read:callable});
const Message=z.object({ts:z.unknown().optional(),text:z.unknown().optional()});
const Captured=z.object({messages:z.array(Message),completeness:z.unknown().optional(),channelId:z.unknown().optional(),messageTs:z.unknown().optional()});
const Target=z.object({threadTs:z.unknown().optional(),channelId:z.unknown().optional(),messageTs:z.unknown().optional()});
const capture=(w:Window)=>shape(SlackCapture,globalValue(w,'slackReplyCapture'));
const first=(w:Window,selector:string)=>instance(w.document.querySelector(selector),w.Element);
const row=(id:string,text:string)=>`<div class="c-message_kit__message" data-message-id="${id}"><span class="c-message_kit__sender">QA</span><div class="c-message_kit__text">${text}</div></div>`;
async function setup(t: TestContext, html: string) {
 const {Window}=await import('happy-dom'); const w=new Window({url:'https://app.slack.com/client/T000001/C000001'});
 w.document.body.innerHTML=html; w.eval(source); t.after(()=>w.happyDOM.close()); return w;
}
test('captures only selected thread, excludes channel neighbours and proves count',async t=>{
 const w=await setup(t,row(ts,'selected')+row('1720000001.000001','other channel message')+`<div class="p-thread_view"><div class="p-thread_view__root">${row(ts,'selected')}</div>${row('1720000002.000001','thread reply')}</div>`);
 const selected=first(w,'.c-message_kit__message');
 const reply=w.document.createElement('button');reply.setAttribute('data-qa','reply_bar');reply.innerText='1 reply';selected.append(reply);
 const raw=await capture(w).capture(selected,()=>true);const c=shape(Captured,raw);
 assert.deepEqual(Array.from(c.messages,m=>m.text),['selected','thread reply']);assert.equal(c.completeness,'complete');assert.equal(ReplyContext.safeParse(raw).success,true);
});
test('switching thread in same channel aborts without delivering mixed context',async t=>{
 const w=await setup(t,row(ts,'selected')+`<div class="p-thread_view"><div class="p-thread_view__root">${row(ts,'selected')}</div><div class="c-scrollbar__hider"></div></div>`);
 const scroller=first(w,'.c-scrollbar__hider');
 Object.defineProperties(scroller,{scrollHeight:{value:1000},clientHeight:{value:100}});
 Object.defineProperty(scroller,'scrollTop',{get:()=>0,set:()=>{first(w,'.p-thread_view__root').innerHTML=row('1720000003.000001','different thread');}});
 await assert.rejects(Promise.resolve(capture(w).capture(first(w,'.c-message_kit__message'),()=>true)),/切り替わりました/);
});
test('virtualized reply without known root is rejected rather than guessed',async t=>{
 const w=await setup(t,`<div class="p-thread_view">${row(ts,'only reply visible')}</div>`);
 await assert.rejects(Promise.resolve(capture(w).capture(first(w,'.c-message_kit__message'),()=>true)),/親メッセージ/);
});
test('large thread reserves selected message within transport schema bounds',async t=>{
 const selectedText='あ'.repeat(16000);
 const w=await setup(t,row(ts,selectedText)+`<div class="p-thread_view"><div class="p-thread_view__root">${row(ts,selectedText)}</div>${[1,2,3,4].map(n=>row(`172000000${n}.000001`,'い'.repeat(15000))).join('')}</div>`);
 const raw=await capture(w).capture(first(w,'.c-message_kit__message'),()=>true);const c=shape(Captured,raw);
 assert.equal(c.messages.find(m=>m.ts===ts)?.text,selectedText);assert.equal(c.completeness,'partial');assert.equal(ReplyContext.safeParse(raw).success,true);
});

test('workspace-only thread list captures without requiring channel navigation',async t=>{
 const w=await setup(t,row(ts,'selected'));
 w.happyDOM.setURL('https://app.slack.com/client/T000001');
 const raw=await capture(w).capture(first(w,'.c-message_kit__message'),()=>true);const c=shape(Captured,raw);
 assert.equal(c.channelId,null);assert.equal(c.messageTs,ts);assert.equal(ReplyContext.safeParse(raw).success,true);
});
test('a message body link to another channel never becomes its channel identity',async t=>{
 const w=await setup(t,row(ts,'selected <a href="https://team.slack.com/archives/C999999/p1720000000000001">linked conversation</a>'));
 const c=shape(Captured,await capture(w).capture(first(w,'.c-message_kit__message'),()=>true));
 assert.equal(c.channelId,'C000001');
});

test('OpenTabs capture resolves permalink root when only a middle reply is rendered',async t=>{
 const middle='1720000002.000001';
 const w=await setup(t,row(middle,'selected reply'));
 w.happyDOM.setURL('https://app.slack.com/client/T000001');
 const selected=first(w,'.c-message_kit__message');
 selected.insertAdjacentHTML('beforeend',`<a class="c-timestamp" href="https://team.slack.com/archives/C000001/p${middle.replace('.','')}?thread_ts=${ts}">time</a>`);
 let target:z.infer<typeof Target>|undefined;
 const context={workspaceId:'T000001',workspaceName:'T000001',channelId:'C000001',messageTs:middle,threadTs:ts,messages:[{ts,author:'QA',text:'parent'},{ts:middle,author:'QA',text:'reply'}],completeness:'complete',note:'all'};
 const c=shape(Captured,await capture(w).capture(selected,()=>true,async(value:unknown)=>{target=shape(Target,value);return {context};}));
 assert.equal(target?.threadTs,ts);assert.equal(target?.channelId,'C000001');assert.equal(c.messages[0]?.text,'parent');
 await assert.rejects(Promise.resolve(capture(w).capture(selected,()=>false,async()=>({context}))),/切り替わりました/);
});

test('thread-list reply timestamp takes precedence over virtual ancestor parent timestamp',async t=>{
 const middle='1720000002.000001';
 const w=await setup(t,`<div class="c-virtual_list__item" data-item-key="${ts}"><div class="c-message_kit__message"><a class="c-timestamp" data-ts="${middle}" href="https://team.slack.com/archives/C000001/p${middle.replace('.','')}?thread_ts=${ts}">time</a><div class="c-message_kit__text">middle reply</div></div></div>`);
 w.happyDOM.setURL('https://app.slack.com/client/T000001');
 const selected=first(w,'.c-message_kit__message');assert.equal(shape(Message,capture(w).read(selected)).ts,middle);
 const context={workspaceId:'T000001',workspaceName:'T000001',channelId:'C000001',messageTs:middle,threadTs:ts,messages:[{ts,author:'QA',text:'parent'},{ts:middle,author:'QA',text:'middle reply'}],completeness:'complete',note:'all'};
 await capture(w).capture(selected,()=>true,async(value:unknown)=>{const target=shape(Target,value);assert.equal(target.channelId,'C000001');assert.equal(target.messageTs,middle);return {context};});
});
