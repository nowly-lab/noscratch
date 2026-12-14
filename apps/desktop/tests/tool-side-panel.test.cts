import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { instance, isCallable, loadModule, member, requireUntyped, runInNewContext, shape } from './helpers/typed-loaders-a.cjs';
const root=path.resolve(__dirname,'../../..');
function load(name:string){return runInNewContext(path.join(root,'apps/browser-extension/terminal',name),{require:()=>requireUntyped('zod')});}
test('action opens native side panel without competing popup',async()=>{
 const configureSidePanel=member(load('side-panel.ts'),'configureSidePanel');let value:unknown;
 await configureSidePanel({setPanelBehavior:async(v:unknown)=>{value=v;}});
 assert.equal(shape(z.object({openPanelOnActionClick:z.unknown().optional()}),value).openPanelOnActionClick,true);
 const source=fs.readFileSync(path.join(root,'apps/desktop/build-terminal-extension.mts'),'utf8');
 assert.match(source,/side_panel:\s*\{\s*default_path:\s*["']popup.html/);
 assert.doesNotMatch(source,/default_popup:/);
});
test('tool summaries are visible before optional technical details',async()=>{
 const {Window}=await import('happy-dom');const window=new Window();
 const file=path.join(root,'apps/browser-extension/terminal/catalog.ts');
 const exports=runInNewContext(file,{require:()=>requireUntyped('zod'),document:window.document});
 const main=window.document.createElement('main');
 member(exports,'renderCatalog')(main,{tools:[{name:'slack__send_message',description:'Provider details',inputSchema:{}}]});
 const summary=instance(main.querySelector('summary'),window.Element);assert.match(summary.textContent,/返信を送信/);
 assert.ok(summary.querySelector('.tool-description'));
 assert.ok(main.querySelector('pre'));assert.equal(instance(main.querySelector('details'),window.HTMLDetailsElement).open,false);
});
test('side panel status keeps the not-allowed code and hides arbitrary failures',async()=>{
 // Same realm as the test, so errors thrown here stay `instanceof Error` as they do in the worker.
 const createCatalogStatus=member(loadModule(path.join(root,'apps/browser-extension/terminal/catalog.ts')),'createCatalogStatus');
 const popupUrl='chrome-extension://id/popup.html',sender={id:'id',url:popupUrl};
 const statusFailingWith=(message:string)=>createCatalogStatus({extensionId:'id',popupUrl,bootstrap:async()=>{throw Error(message);},socketStatus:async()=>false});
 const read=async(message:string)=>{const status:unknown=statusFailingWith(message);if(!isCallable(status))throw new TypeError('createCatalogStatus must return a function');return shape(z.object({state:z.string()}),await status({type:'catalog:status'},sender));};
 assert.equal((await read('EXTENSION_NOT_ALLOWED')).state,'EXTENSION_NOT_ALLOWED');
 assert.equal((await read('PRIVATE')).state,'unavailable');
});
