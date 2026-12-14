import {afterEach,expect,test,vi} from 'vitest';
afterEach(()=>{vi.unstubAllGlobals();vi.resetModules();});
test('actual worker defers persisted uncertain mutations with no offscreen and recovers only through explicit acknowledgement',async()=>{
 const listeners:Array<Parameters<typeof chrome.runtime.onMessage.addListener>[0]>=[];
 let unresolved=['old-mutation'];const reload=vi.fn(),createDocument=vi.fn(async()=>{}),event={addListener:vi.fn()};
 const sendMessage=vi.fn(async(message:{type:string})=>{if(message.type==='update:acknowledge-offscreen'){unresolved=[];return {ok:true};}return {};});
 vi.stubGlobal('chrome',{
  runtime:{id:'owned',getURL:(path:string)=>'chrome-extension://owned/'+path,getManifest:()=>({version:'1.0.0',update_url:'https://clients2.google.com/service/update2/crx'}),getContexts:async()=>[],ContextType:{OFFSCREEN_DOCUMENT:'OFFSCREEN_DOCUMENT',BACKGROUND:'BACKGROUND'},reload,sendMessage,onConnect:event,onUpdateAvailable:event,onInstalled:event,onStartup:event,onMessage:{addListener:(fn:Parameters<typeof chrome.runtime.onMessage.addListener>[0])=>listeners.push(fn)}},
  tabs:{onRemoved:event,onUpdated:event},sidePanel:{setPanelBehavior:async()=>{}},
  management:{getSelf:async()=>({installType:'normal'})},
  storage:{local:{get:async(key:string)=>key==='slackTerminalUpdate'?{slackTerminalUpdate:{pendingVersion:'1.2.0'}}:{slackTerminalUncertainMutations:unresolved},setAccessLevel:async()=>{},set:async()=>{}}},
  offscreen:{Reason:{WORKERS:'WORKERS'},createDocument},alarms:{create:async()=>{},onAlarm:event},
 });
 await import('../../../apps/browser-extension/terminal/worker.js');
 await new Promise(resolve=>setTimeout(resolve,0));createDocument.mockClear();
 const request=(type:string)=>new Promise<{state:string;unresolvedMutations:number}>(resolve=>listeners[0]!({type},{id:'owned',url:'chrome-extension://owned/popup.html'},resolve));
 expect(await request('update:apply')).toMatchObject({state:'deferred',unresolvedMutations:1});expect(reload).not.toHaveBeenCalled();
 await request('update:acknowledge-outcomes');expect(createDocument).toHaveBeenCalledTimes(1);expect(unresolved).toEqual([]);
 expect(await request('update:apply')).toMatchObject({state:'installing',unresolvedMutations:0});expect(reload).toHaveBeenCalledTimes(1);
});
