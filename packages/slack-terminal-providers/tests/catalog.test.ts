import {test,expect,vi} from 'vitest';
import {createCatalogStatus,renderCatalog} from '../../../apps/browser-extension/terminal/catalog.js';
test('catalog status is popup-only, reports real socket readiness and strips bootstrap credentials',async()=>{
 const bootstrap=vi.fn(async()=>({secret:'hidden',deviceToken:'hidden'}));
 let connected=false;
 const status=createCatalogStatus({extensionId:'owned',popupUrl:'chrome-extension://owned/popup.html',bootstrap,socketStatus:async()=>connected});
 expect(await status({type:'catalog:status'},{id:'owned',url:'https://app.slack.com/client/T/C',tab:{id:7}})).toBeUndefined();
 expect(bootstrap).not.toHaveBeenCalled();
 expect(await status({type:'catalog:status'},{id:'owned',url:'chrome-extension://owned/popup.html'})).toEqual({state:'connecting'});
 connected=true;
 const value=await status({type:'catalog:status'},{id:'owned',url:'chrome-extension://owned/popup.html'});
 expect(value).toEqual({state:'ready'});expect(JSON.stringify(value)).not.toContain('hidden');
});
test('permanent bootstrap failure stays explicit',async()=>{
 for(const code of ['STOPPED','AUTH_FAILED','UPGRADE_REQUIRED','UPDATE_PENDING']){
 const status=createCatalogStatus({extensionId:'owned',popupUrl:'chrome-extension://owned/popup.html',bootstrap:async()=>{throw Error(code)},socketStatus:async()=>true});
 expect(await status({type:'catalog:status'},{id:'owned',url:'chrome-extension://owned/popup.html'})).toEqual({state:code});
 }
});
test('catalog displays packaged tools safely with read/write labels and schema details',()=>{
 const root=document.createElement('main');
 renderCatalog(root,{tools:[{name:'slack__read_thread',description:'<script>unsafe</script>',inputSchema:{type:'object',properties:{limit:{type:'number'}}}},{name:'slack__send_message',description:'Send bound reply',inputSchema:{type:'object'}}]});
 expect(root.querySelectorAll('script')).toHaveLength(0);
 expect(root.textContent).toContain('slack__read_thread');expect(root.textContent).toContain('読み取り');expect(root.textContent).toContain('書き込み');expect(root.querySelectorAll('details')).toHaveLength(2);
});
test('catalog shows X tools with the composer as a write operation',()=>{
 const root=document.createElement('main');
 renderCatalog(root,{tools:[{name:'x__read_posts',description:'read',inputSchema:{}},{name:'x__open_composer',description:'compose',inputSchema:{}}]});
 expect(root.querySelector('h2')?.textContent).toBe('X');
 expect(root.textContent).toContain('ポストを読む');expect(root.textContent).toContain('投稿画面を開く');
 expect(root.querySelector('.mutation')?.textContent).toBe('書き込み');
});
