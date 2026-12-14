import { test, expect, vi } from 'vitest';
import { executeRequest, type ExecutionScripting, type ExecutionTabs, type InjectionReply } from '../../../apps/browser-extension/terminal/execute.js';
const request={id:'a0452d4a-08de-4eb1-b15f-60f7bcd46c80',type:'execute',provider:'slack',tool:'slack__send_message',tabId:7,arguments:{}};
function harness({navigate=false,missingDocument=false}={}){
 const calls:{target:chrome.scripting.InjectionTarget}[]=[];
 const scripting:ExecutionScripting={executeScript:async <Args extends unknown[],Result>(input:chrome.scripting.ScriptInjection<Args,Result>):Promise<InjectionReply[]>=>{
   calls.push(input);
   if(calls.length===1)return [{frameId:0,documentId:missingDocument?undefined:'original'}];
   if(navigate)throw Error('No document with id original');
   return [{frameId:0,documentId:'original',result:{result:{messageId:'sent'}}}];
 }};
 const tabs:ExecutionTabs={get:async()=>({url:'https://app.slack.com/client/T123/C123'})};
 return {calls,scripting,tabs};
}
test('mutation execution targets injected document, including same URL reload race',async()=>{
 const h=harness();expect(await executeRequest(request,h.scripting,h.tabs)).toEqual({id:request.id,result:{messageId:'sent'}});
 expect(h.calls[1]?.target).toEqual({tabId:7,documentIds:['original']});
 const moved=harness({navigate:true});await expect(executeRequest(request,moved.scripting,moved.tabs)).rejects.toThrow('No document');expect(moved.calls).toHaveLength(2);
});
test('missing document or unsupported tool fails without executing provider',async()=>{
 const h=harness({missingDocument:true});await expect(executeRequest(request,h.scripting,h.tabs)).rejects.toThrow('TARGET_MISMATCH');expect(h.calls).toHaveLength(1);
 const other=harness();await expect(executeRequest({...request,tool:'browser__evaluate'},other.scripting,other.tabs)).rejects.toThrow('CAPABILITY_UNAVAILABLE');expect(other.calls).toHaveLength(0);
});
// Runs the injected MAIN-world function against a stubbed page, so the
// in-page URL checks are exercised, not only the injection targets.
function gmailHarness(movesTo:string|null){
 const href='https://mail.google.com/mail/u/0/#inbox/FMfcg';
 let current=href;
 const page={get href(){return current;},get origin(){return new URL(current).origin;},get pathname(){return new URL(current).pathname;}};
 const calls:unknown[]=[];
 const scripting:ExecutionScripting={executeScript:async <Args extends unknown[],Result>(input:chrome.scripting.ScriptInjection<Args,Result>):Promise<InjectionReply[]>=>{
   calls.push(input);
   if(calls.length===1)return [{frameId:0,documentId:'original'}];
   const run=(input as unknown as {func:(...args:unknown[])=>Promise<unknown>;args:unknown[]});
   vi.stubGlobal('location',page);
   vi.stubGlobal('SlackTerminalProviders',{execute:async()=>{if(movesTo)current=movesTo;return {messageId:'msg-a:r2084'};}});
   try{return [{frameId:0,documentId:'original',result:await run.func(...run.args)}];}finally{vi.unstubAllGlobals();}
 }};
 const tabs:ExecutionTabs={get:async()=>({url:href}),create:async()=>({id:1})};
 return {calls,scripting,tabs};
}
const gmail={...request,provider:'gmail',tool:'gmail__send_message'};
test('gmail__send_message executes in the bound Gmail document',async()=>{
 const h=gmailHarness(null);
 expect(await executeRequest(gmail,h.scripting,h.tabs)).toEqual({id:gmail.id,result:{messageId:'msg-a:r2084'}});
 expect(h.calls).toHaveLength(2);
});
test('a Gmail send may change only the hash after it returned',async()=>{
 const archived=gmailHarness('https://mail.google.com/mail/u/0/#inbox');
 expect(await executeRequest(gmail,archived.scripting,archived.tabs)).toEqual({id:gmail.id,result:{messageId:'msg-a:r2084'}});
 const otherAccount=gmailHarness('https://mail.google.com/mail/u/1/#inbox');
 await expect(executeRequest(gmail,otherAccount.scripting,otherAccount.tabs)).rejects.toThrow('TARGET_MISMATCH');
 const read=gmailHarness('https://mail.google.com/mail/u/0/#inbox');
 await expect(executeRequest({...gmail,tool:'gmail__read_messages'},read.scripting,read.tabs)).rejects.toThrow('TARGET_MISMATCH');
});
test('the request deadline reaches the page registry',async()=>{
 let seen:unknown;
 const href='https://mail.google.com/mail/u/0/#inbox/FMfcg';
 const calls:unknown[]=[];
 const scripting:ExecutionScripting={executeScript:async <Args extends unknown[],Result>(input:chrome.scripting.ScriptInjection<Args,Result>):Promise<InjectionReply[]>=>{
   calls.push(input);
   if(calls.length===1)return [{frameId:0,documentId:'original'}];
   const run=(input as unknown as {func:(...args:unknown[])=>Promise<unknown>;args:unknown[]});
   vi.stubGlobal('location',new URL(href));
   vi.stubGlobal('SlackTerminalProviders',{execute:async(request:unknown)=>{seen=request;return {messageId:'m'};}});
   try{return [{frameId:0,documentId:'original',result:await run.func(...run.args)}];}finally{vi.unstubAllGlobals();}
 }};
 await executeRequest({...gmail,expiresAt:123456},scripting,{get:async()=>({url:href}),create:async()=>({id:1})});
 expect(seen).toMatchObject({tool:'gmail__send_message',expiresAt:123456});
});
test('teams__send_message runs in the bound Teams document and may not change its URL',async()=>{
 const href='https://teams.live.com/v2/';
 const run=async(movesTo:string|null)=>{
  const calls:unknown[]=[];
  const scripting:ExecutionScripting={executeScript:async <Args extends unknown[],Result>(input:chrome.scripting.ScriptInjection<Args,Result>):Promise<InjectionReply[]>=>{
    calls.push(input);
    if(calls.length===1)return [{frameId:0,documentId:'original'}];
    const fn=(input as unknown as {func:(...args:unknown[])=>Promise<unknown>;args:unknown[]});
    let current=href;
    vi.stubGlobal('location',{get href(){return current;},get origin(){return new URL(current).origin;},get pathname(){return new URL(current).pathname;}});
    vi.stubGlobal('SlackTerminalProviders',{execute:async()=>{if(movesTo)current=movesTo;return {messageId:'1794398999999'};}});
    try{return [{frameId:0,documentId:'original',result:await fn.func(...fn.args)}];}finally{vi.unstubAllGlobals();}
  }};
  return executeRequest({...request,provider:'teams',tool:'teams__send_message'},scripting,{get:async()=>({url:href}),create:async()=>({id:1})});
 };
 expect(await run(null)).toEqual({id:request.id,result:{messageId:'1794398999999'}});
 await expect(run('https://teams.live.com/v2/?ctx=chat')).rejects.toThrow('TARGET_MISMATCH');
});
