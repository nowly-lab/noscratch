import {expect,test} from 'vitest';
import {createExtensionUpdater,createWorkGate} from '../../../apps/browser-extension/terminal/update.js';
function harness(){let saved:object={},reloads=0,checks=0,panels=false,drained=true,resumed=0;const updater=createExtensionUpdater({extensionId:'owned',popupUrl:'chrome-extension://owned/popup.html',installedVersion:'1.0.0',storeManaged:true,read:async()=>saved,write:async value=>{saved=value;},check:async()=>{checks++;return {status:'no_update'};},prepare:async()=>drained,resume:async()=>{resumed++;},panelsSafe:async()=>!panels,reload:()=>{reloads++;},now:()=>100000});return {updater,sender:{id:'owned',url:'chrome-extension://owned/popup.html'},get reloads(){return reloads;},get checks(){return checks;},get resumed(){return resumed;},set panels(value:boolean){panels=value;},set drained(value:boolean){drained=value;},get saved(){return saved;}};}
test('only exact trusted popup may inspect/check/apply; checks are throttled',async()=>{const h=harness();expect(await h.updater.handle({type:'update:check'},{...h.sender,tab:{id:1}})).toBeUndefined();expect(await h.updater.handle({type:'update:apply'},{...h.sender,url:h.sender.url+'?fake'})).toBeUndefined();await h.updater.handle({type:'update:check'},h.sender);expect((await h.updater.handle({type:'update:check'},h.sender))?.state).toBe('throttled');expect(h.checks).toBe(1);expect(h.reloads).toBe(0);});
test('event persists version; dirty or unknown panel and unfinished receipts defer and resume admission',async()=>{const h=harness();await h.updater.available('1.2.0');expect(h.saved).toMatchObject({pendingVersion:'1.2.0'});h.panels=true;expect((await h.updater.handle({type:'update:apply'},h.sender))?.state).toBe('deferred');expect(h.reloads).toBe(0);expect(h.resumed).toBe(1);h.panels=false;h.drained=false;expect((await h.updater.handle({type:'update:apply'},h.sender))?.state).toBe('deferred');expect(h.resumed).toBe(2);h.drained=true;await h.updater.handle({type:'update:apply'},h.sender);expect(h.reloads).toBe(1);});
test('gate tracks all operations and refuses new work while draining',async()=>{const gate=createWorkGate();let finish=()=>{};const running=gate.run(()=>new Promise<void>(resolve=>{finish=resolve;}));expect(gate.prepare()).toBe(false);await expect(gate.run(async()=>1)).rejects.toThrow('UPDATE_PREPARING');finish();await running;expect(gate.prepare()).toBe(true);gate.resume();expect(await gate.run(async()=>1)).toBe(1);});

test('pending version survives a fresh updater and installed version clears stale pending status',async()=>{
 const h=harness();await h.updater.available('1.2.0');let saved=h.saved;
 const deps={extensionId:'owned',popupUrl:h.sender.url,installedVersion:'1.0.0',storeManaged:true,read:async()=>saved,write:async(value:object)=>{saved=value;},check:async()=>({status:'no_update'}),prepare:async()=>true,resume:async()=>{},panelsSafe:async()=>true,reload:()=>{},now:()=>100000};
 expect(await createExtensionUpdater(deps).handle({type:'update:status'},h.sender)).toMatchObject({pendingVersion:'1.2.0',state:'available'});
 expect(await createExtensionUpdater({...deps,installedVersion:'1.2.0'}).handle({type:'update:status'},h.sender)).toMatchObject({state:'current'});
 let checks=0;const dev=createExtensionUpdater({...deps,storeManaged:false,check:async()=>{checks++;return {status:'no_update'};}});
 expect((await dev.handle({type:'update:check'},h.sender))?.state).toBe('development');expect((await dev.handle({type:'update:apply'},h.sender))?.state).toBe('development');expect(checks).toBe(0);
});
test('concurrent apply has only one preparation and refusal reopens admission',async()=>{
 const h=harness();await h.updater.available('1.2.0');let finish=(value:boolean)=>{};let prepares=0,reloads=0,resumes=0;
 const updater=createExtensionUpdater({extensionId:'owned',popupUrl:h.sender.url,installedVersion:'1',storeManaged:true,read:async()=>h.saved,write:async()=>{},check:async()=>({status:'no_update'}),prepare:()=>{prepares++;return new Promise<boolean>(resolve=>{finish=resolve;});},resume:async()=>{resumes++;},panelsSafe:async()=>true,reload:()=>{reloads++;},now:Date.now});
 const first=updater.handle({type:'update:apply'},h.sender);await Promise.resolve();await Promise.resolve();await Promise.resolve();const second=updater.handle({type:'update:apply'},h.sender);await Promise.resolve();finish(false);await first;await second;expect(prepares).toBe(1);expect(reloads).toBe(0);expect(resumes).toBe(1);
});

test('read failures recover; uncertain mutation persists across restart until explicit verified acknowledgement',async()=>{
 const {createReceiptGuard}=await import('../../../apps/browser-extension/terminal/update.js');let saved:string[]=[];
 const deps={read:async()=>saved,write:async(ids:string[])=>{saved=ids;}};
 const guard=createReceiptGuard(deps);
 await expect(guard.run({id:'read-1',tool:'slack__read_thread'},async()=>{throw Error('Disconnected');})).rejects.toThrow('Disconnected');expect(await guard.count()).toBe(0);
 await expect(guard.run({id:'send-1',tool:'slack__send_message'},async()=>{throw Error('Disconnected');})).rejects.toThrow('Disconnected');
 const restarted=createReceiptGuard(deps);expect(await restarted.count()).toBe(1);
 await restarted.run({id:'read-2',tool:'slack__read_thread'},async()=>{});expect(await restarted.count()).toBe(1);
 await restarted.acknowledgeVerified();expect(await restarted.count()).toBe(0);
 let executions=0;await restarted.run({id:'send-2',tool:'chatwork__send_message'},async()=>{executions++;});expect(executions).toBe(1);expect(await restarted.count()).toBe(0);
});
test('a Teams send is recorded as an unresolved receipt until handed back',async()=>{
 const {createReceiptGuard}=await import('../../../apps/browser-extension/terminal/update.js');let saved:string[]=[];const guard=createReceiptGuard({read:async()=>saved,write:async ids=>{saved=ids;}});
 await expect(guard.run({id:'teams-1',tool:'teams__send_message'},async()=>{throw Error('Disconnected');})).rejects.toThrow('Disconnected');
 expect(await guard.count()).toBe(1);
});
test('a Gmail send is recorded as an unresolved receipt until handed back',async()=>{
 const {createReceiptGuard}=await import('../../../apps/browser-extension/terminal/update.js');let saved:string[]=[];const guard=createReceiptGuard({read:async()=>saved,write:async ids=>{saved=ids;}});
 await expect(guard.run({id:'gmail-1',tool:'gmail__send_message'},async()=>{throw Error('Disconnected');})).rejects.toThrow('Disconnected');
 expect(await guard.count()).toBe(1);
});

test('only trusted popup can acknowledge verified outcomes; mutation deferral explains manual recovery',async()=>{
 const h=harness();await h.updater.available('1.2.0');let unresolved=1,acknowledged=0,reloads=0;
 const updater=createExtensionUpdater({extensionId:'owned',popupUrl:h.sender.url,installedVersion:'1',storeManaged:true,read:async()=>h.saved,write:async()=>{},check:async()=>({status:'no_update'}),prepare:async()=>unresolved===0,resume:async()=>{},panelsSafe:async()=>true,unresolved:async()=>unresolved,acknowledgeVerified:async()=>{acknowledged++;unresolved=0;return true;},reload:()=>{reloads++;},now:Date.now});
 const held=await updater.handle({type:'update:apply'},h.sender);expect(held?.unresolvedMutations).toBe(1);expect(held?.message).toContain('送信履歴');expect(reloads).toBe(0);
 expect(await updater.handle({type:'update:acknowledge-outcomes'},{...h.sender,url:'https://app.slack.com',tab:{id:1}})).toBeUndefined();expect(acknowledged).toBe(0);
 await updater.handle({type:'update:acknowledge-outcomes'},h.sender);expect(acknowledged).toBe(1);await updater.handle({type:'update:apply'},h.sender);expect(reloads).toBe(1);
});
