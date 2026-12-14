import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { z } from 'zod';
import { defaultPreferences } from '@slack-terminal/runtime/reply-preferences';
import { loadModule, member, shape, toCallable } from './helpers/typed-loaders-a.cjs';
function load(){const file=path.resolve(__dirname,'../../browser-extension/terminal/reply-settings.ts');const exports=loadModule(file,{},(name,fallback)=>{if(name!=='./setup-state.js')return fallback(name);return loadModule(path.join(path.dirname(file),'setup-state.ts'));});return {createReplySettings:(deps:unknown)=>toCallable(member(exports,'createReplySettings')(deps))};}
const Command=z.object({provider:z.unknown().optional(),preferences:z.unknown().optional(),llm:z.unknown().optional()});
const Read=z.object({preferences:z.object({llm:z.unknown().optional()})}),Readiness=z.object({engine:z.object({llm:z.unknown().optional()})});
test('only the exact trusted side panel may read/save validated site preferences',async()=>{let calls=0;const h=load().createReplySettings({extensionId:'owned',popupUrl:'chrome-extension://owned/popup.html',request:async(raw:unknown)=>{const command=shape(Command,raw);calls++;return {ok:true,value:{provider:command.provider,preferences:command.preferences||defaultPreferences()}};}});const sender={id:'owned',url:'chrome-extension://owned/popup.html'};
 for(const bad of [{...sender,tab:{id:7}},{...sender,url:'https://app.slack.com/client/team'},{...sender,id:'other'}])assert.equal(await h({type:'onboarding:read',provider:'slack'},bad),undefined);assert.equal(calls,0);
 const result=shape(Read,await h({type:'onboarding:read',provider:'chatwork'},sender));assert.equal(result.preferences.llm,'claude');assert.equal(calls,1);
 await assert.rejects(Promise.resolve(h({type:'onboarding:save',provider:'chatwork',preferences:{llm:'arbitrary-command'}},sender)));assert.equal(calls,1);
});
test('owned onboarding tab can read readiness, while foreign or nested tabs cannot',async()=>{
 const url='chrome-extension://owned/onboarding.html';let calls=0;
 const h=load().createReplySettings({extensionId:'owned',popupUrl:'chrome-extension://owned/popup.html',onboardingUrl:url,request:async(raw:unknown)=>{const c=shape(Command,raw);calls++;return {ok:true,value:{provider:c.provider,preferences:defaultPreferences(),engine:{llm:c.llm||'claude',state:'ready',code:null}}};}});
 const sender={id:'owned',url:url+'?provider=chatwork',frameId:0,tab:{id:1}};
 const v=shape(Readiness,await h({type:'onboarding:readiness',provider:'chatwork',llm:'codex'},sender));assert.equal(v.engine.llm,'codex');
 for(const bad of [{...sender,frameId:2},{...sender,id:'foreign'},{...sender,url:url+'.evil'}])assert.equal(await h({type:'onboarding:readiness',provider:'chatwork'},bad),undefined);assert.equal(calls,1);
});
