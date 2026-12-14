import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { z } from 'zod';
import { callable, loadModule, member, shape } from './helpers/typed-loaders-a.cjs';
const Module=z.object({focusReplyTab:callable,reopenReplyConversation:callable});
function load(){const file=path.resolve(__dirname,'../../browser-extension/terminal/reply-tabs.ts');const exports=loadModule(file,{esModuleInterop:true});return shape(Module,{focusReplyTab:member(exports,'focusReplyTab'),reopenReplyConversation:member(exports,'reopenReplyConversation')});}
function fakes(open:boolean){
 const calls:unknown[][]=[];
 const tabs={get:async(id:number)=>{calls.push(['get',id]);if(!open)throw Error('No tab with id');return {id,windowId:3,url:'https://app.slack.com/client/T1/C1'};},update:async(id:number,p:object)=>{calls.push(['update',id,p]);return {};},create:async(p:{url:string})=>{calls.push(['create',p]);return {id:42};}};
 const windows={update:async(id:number,p:object)=>{calls.push(['window',id,p]);return {};}};
 return {tabs,windows,calls};
}
test('focusReplyTab brings the tab and its window to front',async()=>{
 const m=load(),f=fakes(true);
 assert.equal(await m.focusReplyTab(7,f.tabs,f.windows),'focused');
 assert.deepEqual(f.calls.slice(1),[['update',7,{active:true}],['window',3,{focused:true}]]);
});
test('focusReplyTab reports a closed tab without opening anything',async()=>{
 const m=load(),f=fakes(false);
 assert.equal(await m.focusReplyTab(7,f.tabs,f.windows),'closed');
 assert.equal(f.calls.some(c=>c[0]==='update'||c[0]==='create'),false);
});
test('reopenReplyConversation opens only https service URLs in a new active tab',async()=>{
 const m=load(),f=fakes(false);
 assert.equal(await m.reopenReplyConversation('https://app.slack.com/client/T1/C1',f.tabs),42);
 assert.deepEqual(f.calls.at(-1),['create',{url:'https://app.slack.com/client/T1/C1',active:true}]);
 await assert.rejects(Promise.resolve(m.reopenReplyConversation('javascript:alert(1)',f.tabs)),/TARGET_MISMATCH/);
 await assert.rejects(Promise.resolve(m.reopenReplyConversation('https://evil.example/',f.tabs)),/TARGET_MISMATCH/);
});
test('reply-focus-tab from the bridge answers ok or TAB_CLOSED for the bridge',async()=>{
 const file=path.resolve(__dirname,'../../browser-extension/terminal/reply-tabs.ts');const exports=loadModule(file,{esModuleInterop:true});
 const m=shape(z.object({focusTabResult:callable}),{focusTabResult:member(exports,'focusTabResult')});
 const open=fakes(true),closed=fakes(false);
 assert.deepEqual(await m.focusTabResult({type:'reply-focus-tab',tabId:7},open.tabs,open.windows),{result:'ok'});
 assert.deepEqual(open.calls.slice(1),[['update',7,{active:true}],['window',3,{focused:true}]]);
 assert.deepEqual(await m.focusTabResult({type:'reply-focus-tab',tabId:7},closed.tabs,closed.windows),{error:'TAB_CLOSED'});
 assert.deepEqual(await m.focusTabResult({type:'reply-focus-tab',tabId:-1},open.tabs,open.windows),{error:'TARGET_MISMATCH'});
});
