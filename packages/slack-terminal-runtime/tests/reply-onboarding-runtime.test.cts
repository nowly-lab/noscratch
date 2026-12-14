import {test} from 'node:test';import assert from 'node:assert/strict';import * as fs from 'node:fs';import * as os from 'node:os';import * as path from 'node:path';import {randomUUID} from 'node:crypto';
import {createReplyManager} from '../src/replies.cjs';import {defaultPreferences} from '../src/reply-preferences.cjs';import {createSessionManager,type SessionManager} from '../src/sessions.cjs';
import type {Command,Response,ReplyPreferences,LlmReadiness,ReplyProvider} from '../src/types.cjs';
const appId=randomUUID();
// A real session manager supplies every member the reply manager may touch; each test overrides only what it observes.
const sessionManager=(overrides:Partial<SessionManager>):SessionManager=>({...createSessionManager({spawn:()=>assert.fail('unexpected terminal spawn'),shell:'/bin/zsh',cwd:os.tmpdir()}),...overrides});
const unsupported=async():Promise<Response>=>({ok:false,code:'UNSUPPORTED',message:'unsupported'});
type Settings={provider:ReplyProvider;preferences:ReplyPreferences;engine?:LlmReadiness};
const settingsOf=(r:Response):Settings=>{if(r.ok&&r.value&&'preferences' in r.value)return r.value;throw Error('Expected a reply settings response');};
const engineOf=(r:Response):LlmReadiness=>{const engine=settingsOf(r).engine;if(!engine)throw Error('Expected a readiness response');return engine;};
const code=(r:Response):string|undefined=>r.ok?undefined:r.code;
test('site settings choose actual engine, folder and role prompt only at next launch',async t=>{const profile=fs.mkdtempSync(path.join(os.tmpdir(),'reply-launch-'));t.after(()=>fs.rmSync(profile,{recursive:true,force:true}));let created:Command|undefined;const createdCommand=()=>{if(created?.op!=='create')throw Error('Expected a create command');return created;};const base=sessionManager({appId:appId,beginUpdateWork:()=>()=>{},list:()=>[],request:unsupported,createReplySession:async(_client,c)=>{created=c;return {ok:true,value:null};}});const context={provider:'chatwork',workspaceId:'CW123',workspaceName:'Room',channelId:'123',messageTs:'123456',threadTs:'123456',messages:[{ts:'123456',author:'a',text:'fixture'}],completeness:'partial',note:''};
 const manager=createReplyManager({manager:base,userData:profile,defaultDirectory:profile,chooseDirectory:async()=>assert.fail('unexpected picker'),resolveCapture:async()=>({target:{provider:'chatwork',connectionId:'connection',accountId:'123',workspaceId:'CW123',conversationId:'123',messageId:'123456',threadId:'123456'},credentialRef:'ref',tabId:7})});
 const settings=await manager.request('client',{op:'reply-preferences',appId:appId,provider:'chatwork'});assert.equal(settings.ok,true);assert.equal(settingsOf(settings).preferences.llm,'claude');
 const launch=()=>manager.request('client',{op:'reply-start',appId:appId,requestId:randomUUID(),issuedAt:Date.now(),captureId:randomUUID(),context});assert.equal((await launch()).ok,true);assert.equal(createdCommand().replyLlm,'claude');assert.equal(createdCommand().replyRoles?.length,3);assert.doesNotMatch(createdCommand().codexPrompt ?? '',/noscratch.reply.v1|noscratch__present_replies|ポップアップ/);assert.match(createdCommand().codexPrompt ?? '',/ターミナル/);assert.doesNotMatch(createdCommand().codexPrompt ?? '',/4パターン/);
 const prefs=defaultPreferences();prefs.llm='codex';prefs.cwd=profile;prefs.roles=prefs.roles.map(r=>({...r,selected:r.id==='customer'}));assert.equal((await manager.request('client',{op:'reply-preferences',appId:appId,provider:'chatwork',preferences:prefs})).ok,true);await launch();assert.equal(createdCommand().replyLlm,'codex');assert.equal(createdCommand().cwd,fs.realpathSync(profile));assert.deepEqual(createdCommand().replyRoles?.map(r=>r.id),['customer']);assert.equal(settingsOf(await manager.request('client',{op:'reply-preferences',appId:appId,provider:'slack'})).preferences.llm,'claude');const folder=path.join(profile,'deleted-folder');fs.mkdirSync(folder);prefs.cwd=folder;await manager.request('client',{op:'reply-preferences',appId:appId,provider:'chatwork',preferences:prefs});fs.rmdirSync(folder);assert.equal((await launch()).ok,true);assert.equal(createdCommand().cwd,fs.realpathSync(path.join(profile,'chatwork','CW123')));assert.equal(settingsOf(await manager.request('client',{op:'reply-preferences',appId:appId,provider:'chatwork'})).preferences.cwd,null,'the missing preference folder is cleared');assert.deepEqual(settingsOf(await manager.request('client',{op:'reply-preferences',appId:appId,provider:'chatwork'})).preferences.completed,prefs.completed,'completion flags are unchanged');
});
test('readiness reports the selected CLI prerequisite and prevents capture/launch when login is missing',async t=>{
 const profile=fs.mkdtempSync(path.join(os.tmpdir(),'reply-ready-'));t.after(()=>fs.rmSync(profile,{recursive:true,force:true}));let launches=0,captures=0;
 const base=sessionManager({appId:appId,beginUpdateWork:()=>()=>{},list:()=>[],request:unsupported,createReplySession:async()=>{launches++;return {ok:true,value:null};}});
 const manager=createReplyManager({manager:base,userData:profile,defaultDirectory:profile,chooseDirectory:async()=>assert.fail('picker before readiness'),resolveCapture:async()=>{captures++;return assert.fail('capture before readiness');},checkLlm:async llm=>({llm,state:'login_required',code:'CLAUDE_LOGIN_REQUIRED'})});
 const result=await manager.request('client',{op:'reply-readiness',appId:appId,provider:'slack'});assert.equal(engineOf(result).state,'login_required');assert.equal(settingsOf(result).preferences.completed.cwd,false);
 const context={workspaceId:'T123456',workspaceName:'Test',channelId:'C123456',messageTs:'1234567890.123456',threadTs:'1234567890.123456',messages:[{ts:'1234567890.123456',author:'a',text:'fixture'}],completeness:'partial',note:''};
 const failed=await manager.request('client',{op:'reply-start',appId:appId,requestId:randomUUID(),issuedAt:Date.now(),captureId:randomUUID(),context});assert.equal(code(failed),'CLAUDE_LOGIN_REQUIRED');assert.equal(launches,0);assert.equal(captures,0);
});
test('readiness respects update admission before spawning CLI probes',async t=>{
 const profile=fs.mkdtempSync(path.join(os.tmpdir(),'reply-ready-update-'));t.after(()=>fs.rmSync(profile,{recursive:true,force:true}));let probes=0;
 const base=sessionManager({appId:appId,beginUpdateWork:()=>{throw Object.assign(Error('update preparing'),{code:'UPDATE_PREPARING'});},request:unsupported});
 const manager=createReplyManager({manager:base,userData:profile,defaultDirectory:profile,chooseDirectory:async()=>assert.fail('unexpected picker'),checkLlm:async llm=>{probes++;return {llm,state:'ready',code:null};}});
 const result=await manager.request('client',{op:'reply-readiness',appId:appId,provider:'slack'});assert.equal(code(result),'UPDATE_PREPARING');assert.equal(probes,0);
});
test('missing saved workspace starts in the managed folder and is rewritten to it',async t=>{
 const profile=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'reply-missing-')));t.after(()=>fs.rmSync(profile,{recursive:true,force:true}));const folder=path.join(profile,'work');fs.mkdirSync(folder);
 const managed=path.join(profile,'workspaces');fs.mkdirSync(managed);let created:Command|undefined;
 const base=sessionManager({appId:appId,beginUpdateWork:()=>()=>{},list:()=>[],request:unsupported,createReplySession:async(_client,c)=>{created=c;return {ok:true,value:null};}});
 const context={workspaceId:'T123456',workspaceName:'Test',channelId:'C123456',messageTs:'1234567890.123456',threadTs:'1234567890.123456',messages:[{ts:'1234567890.123456',author:'a',text:'fixture'}],completeness:'partial',note:''};
 const manager=createReplyManager({manager:base,userData:profile,defaultDirectory:managed,chooseDirectory:async()=>assert.fail('reply-start must not open the picker'),resolveCapture:async()=>({target:{provider:'slack',connectionId:'connection',accountId:'U1',workspaceId:'T123456',conversationId:'C123456',messageId:'1234567890.123456',threadId:'1234567890.123456'},credentialRef:'ref',tabId:7})});
 const cmd=(op:string,extra:Record<string,unknown>={})=>({op,appId:appId,requestId:randomUUID(),issuedAt:Date.now(),...extra});
 assert.equal((await manager.request('client',{op:'workspace-folder',appId:appId,requestId:randomUUID(),workspace:{workspaceId:context.workspaceId,workspaceName:context.workspaceName},cwd:folder})).ok,true);fs.rmdirSync(folder);
 const result=await manager.request('client',cmd('reply-start',{captureId:randomUUID(),context}));assert.equal(result.ok,true);
 assert.equal(created?.op==='create'?created.cwd:null,path.join(managed,'slack','T123456'));
 assert.equal(JSON.parse(fs.readFileSync(path.join(profile,'workspace-folders.json'),'utf8')).folders.T123456.path,path.join(managed,'slack','T123456'),'the saved value is rewritten to the managed folder');
});
test('clearing a missing preference never reverts a save made while the reply was starting',async t=>{
 const profile=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'reply-race-')));t.after(()=>fs.rmSync(profile,{recursive:true,force:true}));
 const gone=path.join(profile,'gone'),next=path.join(profile,'next');fs.mkdirSync(gone);fs.mkdirSync(next);
 let release:()=>void=()=>{};const held=new Promise<void>(r=>{release=r;});let probes=0;
 const base=sessionManager({appId:appId,beginUpdateWork:()=>()=>{},list:()=>[],request:unsupported,createReplySession:async()=>({ok:true,value:null})});
 const manager=createReplyManager({manager:base,userData:profile,defaultDirectory:profile,chooseDirectory:async()=>assert.fail('unexpected picker'),
  checkLlm:async llm=>{if(probes++===0)await held;return {llm,state:'ready',code:null};},
  resolveCapture:async()=>({target:{provider:'slack',connectionId:'c',accountId:'U1',workspaceId:'T123456',conversationId:'C123456',messageId:'1234567890.123456',threadId:'1234567890.123456'},credentialRef:'ref',tabId:7})});
 const first=defaultPreferences();first.cwd=gone;assert.equal((await manager.request('client',{op:'reply-preferences',appId:appId,provider:'slack',preferences:first})).ok,true);fs.rmdirSync(gone);
 const context={workspaceId:'T123456',workspaceName:'Test',channelId:'C123456',messageTs:'1234567890.123456',threadTs:'1234567890.123456',messages:[{ts:'1234567890.123456',author:'a',text:'fixture'}],completeness:'partial',note:''};
 const starting=manager.request('client',{op:'reply-start',appId:appId,requestId:randomUUID(),issuedAt:Date.now(),captureId:randomUUID(),context});
 await new Promise(r=>setImmediate(r));
 const changed=defaultPreferences();changed.llm='codex';changed.cwd=next;changed.completed.cwd=true;
 assert.equal((await manager.request('client',{op:'reply-preferences',appId:appId,provider:'slack',preferences:changed})).ok,true);
 release();assert.equal((await starting).ok,true);
 const stored=settingsOf(await manager.request('client',{op:'reply-preferences',appId:appId,provider:'slack'})).preferences;
 assert.equal(stored.llm,'codex');assert.equal(stored.cwd,next);assert.equal(stored.completed.cwd,true);
});
test('a missing preference is cleared when a saved folder is used; an inaccessible one is kept',async t=>{
 const profile=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'reply-saved-')));t.after(()=>{fs.chmodSync(path.join(profile,'locked'),0o700);fs.rmSync(profile,{recursive:true,force:true});});
 const saved=path.join(profile,'saved'),gone=path.join(profile,'gone'),locked=path.join(profile,'locked');fs.mkdirSync(saved);fs.mkdirSync(gone);fs.mkdirSync(locked);
 let created:Command|undefined;
 const base=sessionManager({appId:appId,beginUpdateWork:()=>()=>{},list:()=>[],request:unsupported,createReplySession:async(_client,c)=>{created=c;return {ok:true,value:null};}});
 const manager=createReplyManager({manager:base,userData:profile,defaultDirectory:profile,chooseDirectory:async()=>assert.fail('unexpected picker'),
  resolveCapture:async()=>({target:{provider:'slack',connectionId:'c',accountId:'U1',workspaceId:'T123456',conversationId:'C123456',messageId:'1234567890.123456',threadId:'1234567890.123456'},credentialRef:'ref',tabId:7})});
 const context={workspaceId:'T123456',workspaceName:'Test',channelId:'C123456',messageTs:'1234567890.123456',threadTs:'1234567890.123456',messages:[{ts:'1234567890.123456',author:'a',text:'fixture'}],completeness:'partial',note:''};
 const start=()=>manager.request('client',{op:'reply-start',appId:appId,requestId:randomUUID(),issuedAt:Date.now(),captureId:randomUUID(),context});
 assert.equal((await manager.request('client',{op:'workspace-folder',appId:appId,requestId:randomUUID(),workspace:{workspaceId:'T123456',workspaceName:'Test'},cwd:saved})).ok,true);
 const prefs=defaultPreferences();prefs.cwd=locked;await manager.request('client',{op:'reply-preferences',appId:appId,provider:'slack',preferences:prefs});
 fs.chmodSync(locked,0o000);
 assert.equal((await start()).ok,true);assert.equal(created?.op==='create'?created.cwd:null,saved);
 assert.equal(settingsOf(await manager.request('client',{op:'reply-preferences',appId:appId,provider:'slack'})).preferences.cwd,locked,'an inaccessible folder is not treated as gone');
 fs.chmodSync(locked,0o700);
 prefs.cwd=gone;await manager.request('client',{op:'reply-preferences',appId:appId,provider:'slack',preferences:prefs});fs.rmdirSync(gone);
 assert.equal((await start()).ok,true);assert.equal(created?.op==='create'?created.cwd:null,saved);
 assert.equal(settingsOf(await manager.request('client',{op:'reply-preferences',appId:appId,provider:'slack'})).preferences.cwd,null);
});
test('an inaccessible saved folder is not rewritten',async t=>{
 const profile=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'reply-locked-saved-')));const locked=path.join(profile,'locked');t.after(()=>{fs.chmodSync(locked,0o700);fs.rmSync(profile,{recursive:true,force:true});});fs.mkdirSync(locked);
 const base=sessionManager({appId:appId,beginUpdateWork:()=>()=>{},list:()=>[],request:unsupported,createReplySession:async()=>({ok:true,value:null})});
 const manager=createReplyManager({manager:base,userData:profile,defaultDirectory:profile,chooseDirectory:async()=>assert.fail('unexpected picker'),
  resolveCapture:async()=>({target:{provider:'slack',connectionId:'c',accountId:'U1',workspaceId:'T123456',conversationId:'C123456',messageId:'1234567890.123456',threadId:'1234567890.123456'},credentialRef:'ref',tabId:7})});
 assert.equal((await manager.request('client',{op:'workspace-folder',appId:appId,requestId:randomUUID(),workspace:{workspaceId:'T123456',workspaceName:'Test'},cwd:locked})).ok,true);
 const before=fs.readFileSync(path.join(profile,'workspace-folders.json'),'utf8');fs.chmodSync(locked,0o000);
 const context={workspaceId:'T123456',workspaceName:'Test',channelId:'C123456',messageTs:'1234567890.123456',threadTs:'1234567890.123456',messages:[{ts:'1234567890.123456',author:'a',text:'fixture'}],completeness:'partial',note:''};
 assert.equal((await manager.request('client',{op:'reply-start',appId:appId,requestId:randomUUID(),issuedAt:Date.now(),captureId:randomUUID(),context})).ok,true);
 assert.equal(fs.readFileSync(path.join(profile,'workspace-folders.json'),'utf8'),before);
});
