import {afterEach,expect,test,vi} from 'vitest';
afterEach(()=>{vi.unstubAllGlobals();vi.resetModules();vi.restoreAllMocks();});
// The actual worker with a synthetic chrome: the knowledge menu registers when the menus API is
// there, and its absence turns off only this feature (the worker still answers messages).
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
type StubbedRuntime={chrome:{runtime:{lastError?:{message:string}}}};
// Chrome's menus API: every version takes a callback (errors in runtime.lastError during it); only
// Chrome 123+ also returns a promise when the callback is left out. Chrome 116-122 returns undefined.
function menus(items:Map<string,object>,clickListeners:unknown[],promises:boolean){
 const runtime=()=>(globalThis as unknown as StubbedRuntime).chrome.runtime;
 const answer=(error:string|undefined,done:(()=>void)|undefined)=>{
  if(done){if(error)runtime().lastError={message:error};done();runtime().lastError=undefined;return undefined;}
  if(promises)return error?Promise.reject(Error(error)):Promise.resolve();
  return undefined;
 };
 return {
  update:vi.fn((id:string,_props:object,done?:()=>void)=>answer(items.has(id)?undefined:`Cannot find menu item with id ${id}`,done)),
  create:vi.fn((item:{id:string},done?:()=>void)=>{items.set(item.id,item);return answer(undefined,done);}),
  remove:vi.fn(),removeAll:vi.fn(),
  onClicked:{addListener:(fn:unknown)=>clickListeners.push(fn)},
 };
}

test.each([['Chrome 123+ (promises)',true],['Chrome 116-122 (callbacks only)',false]])('with the menus API on %s the actual worker registers exactly its own selection menu and a click listener',async(_name,promises)=>{
 const items=new Map<string,object>(),clickListeners:unknown[]=[];
 const contextMenus=menus(items,clickListeners,promises);
 const errors=vi.spyOn(console,'error').mockImplementation(()=>{});
 const {messageListeners}=stubChrome(contextMenus);
 await import('../../../apps/browser-extension/terminal/worker.js');
 await settle();
 expect([...items.keys()]).toEqual(['noscratch-knowledge-save']);
 expect(items.get('noscratch-knowledge-save')).toMatchObject({title:'Noscratchのナレッジに保存',contexts:['selection']});
 expect((items.get('noscratch-knowledge-save') as {documentUrlPatterns:string[]}).documentUrlPatterns).toHaveLength(6);
 expect(clickListeners).toHaveLength(1);
 expect(contextMenus.remove).not.toHaveBeenCalled();
 expect(contextMenus.removeAll).not.toHaveBeenCalled();
 expect(messageListeners.length).toBeGreaterThan(0);
 expect(errors.mock.calls.map(call=>String(call[0])).filter(text=>text.includes('ナレッジ'))).toEqual([]);
});

test('without the menus API the actual worker keeps answering messages and logs only a fixed message',async()=>{
 const errors=vi.spyOn(console,'error').mockImplementation(()=>{});
 const {messageListeners}=stubChrome(undefined);
 await import('../../../apps/browser-extension/terminal/worker.js');
 await settle();
 expect(messageListeners.length).toBeGreaterThan(0);
 expect(errors.mock.calls.map(call=>String(call[0])).filter(text=>text.includes('ナレッジ'))).toEqual(['Noscratchのナレッジ保存メニューを登録できませんでした。拡張を再読み込みしてください。']);
});
