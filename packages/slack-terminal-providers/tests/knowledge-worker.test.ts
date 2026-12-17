import {afterEach,expect,test,vi} from 'vitest';
afterEach(()=>{vi.unstubAllGlobals();vi.resetModules();vi.restoreAllMocks();});
// The actual worker with a synthetic chrome. Knowledge starts from each message's bookmark now,
// so the worker never registers a context menu, even when Chrome offers the menus API.
function stubChrome(contextMenus:object|undefined){
 const messageListeners:unknown[]=[],event={addListener:vi.fn()};
 vi.stubGlobal('chrome',{
  runtime:{id:'owned',getURL:(path:string)=>'chrome-extension://owned/'+path,getManifest:()=>({version:'1.0.0'}),getContexts:async()=>[],ContextType:{OFFSCREEN_DOCUMENT:'OFFSCREEN_DOCUMENT',BACKGROUND:'BACKGROUND'},reload:vi.fn(),sendMessage:vi.fn(async()=>({})),lastError:undefined,onConnect:event,onUpdateAvailable:event,onInstalled:event,onStartup:event,onMessage:{addListener:(fn:unknown)=>messageListeners.push(fn)}},
  tabs:{onRemoved:event,onUpdated:event},sidePanel:{setPanelBehavior:async()=>{}},
  management:{getSelf:async()=>({installType:'normal'})},
  storage:{local:{get:async()=>({}),setAccessLevel:async()=>{},set:async()=>{}}},
  offscreen:{Reason:{WORKERS:'WORKERS'},createDocument:vi.fn(async()=>{})},alarms:{create:async()=>{},onAlarm:event},
  scripting:{executeScript:vi.fn(async()=>[])},
  ...(contextMenus?{contextMenus}:{}),
 });
 return {messageListeners};
}
const settle=()=>new Promise(resolve=>setTimeout(resolve,10));

test('the actual worker never touches the menus API and still answers messages',async()=>{
 const contextMenus={create:vi.fn(),update:vi.fn(),remove:vi.fn(),removeAll:vi.fn(),onClicked:{addListener:vi.fn()}};
 const errors=vi.spyOn(console,'error').mockImplementation(()=>{});
 const {messageListeners}=stubChrome(contextMenus);
 await import('../../../apps/browser-extension/terminal/worker.js');
 await settle();
 for(const fn of [contextMenus.create,contextMenus.update,contextMenus.remove,contextMenus.removeAll,contextMenus.onClicked.addListener])expect(fn).not.toHaveBeenCalled();
 expect(messageListeners.length).toBeGreaterThan(0);
 expect(errors.mock.calls.map(call=>String(call[0])).filter(text=>text.includes('ナレッジ'))).toEqual([]);
});

test('the extension manifest no longer asks for the contextMenus permission',async()=>{
 const {readFile}=await import('node:fs/promises'),{resolve}=await import('node:path');
 // vitest runs from this package (its test environment gives no file: import.meta.url).
 const source=await readFile(resolve(process.cwd(),'../../apps/desktop/build-terminal-extension.mts'),'utf8');
 const permissions=/permissions: \[([^\]]*)\]/.exec(source)?.[1]??'';
 expect(permissions).toContain('"scripting"');
 expect(permissions).not.toContain('contextMenus');
});
