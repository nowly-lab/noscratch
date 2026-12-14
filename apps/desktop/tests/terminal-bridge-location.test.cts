import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { isCallable, loadModule, member } from './helpers/typed-loaders-a.cjs';
const file=path.resolve(__dirname,'../../browser-extension/terminal/bridge.ts');
type Bridge={bootstrap:()=>Promise<unknown>};
const isBridge=(value:unknown):value is Bridge=>typeof value==='object'&&value!==null&&'bootstrap' in value&&isCallable(value.bootstrap);
const bridgeFailingWith=(message:string):Bridge=>{
 const bridge:unknown=member(loadModule(file),'createTerminalBridge')({
  extensionId:'a'.repeat(32),getURL:(p:string)=>'chrome-extension://'+'a'.repeat(32)+'/'+p,
  readIdentity:async()=>undefined,saveIdentity:async()=>{},
  native:async()=>{throw Error(message);},rpc:async()=>null,
 });
 if(!isBridge(bridge))throw new TypeError('createTerminalBridge must return a bridge');
 return bridge;
};
test('connect refused by Chrome fails bootstrap with EXTENSION_NOT_ALLOWED',async()=>{
 await assert.rejects(bridgeFailingWith('Access to the specified native messaging host is forbidden.').bootstrap(),{message:'EXTENSION_NOT_ALLOWED'});
});
test('other native failures keep their text',async()=>{
 await assert.rejects(bridgeFailingWith('Specified native messaging host not found.').bootstrap(),{message:'Specified native messaging host not found.'});
});
