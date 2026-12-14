import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { start } from '../terminal/startup.cjs';
test('packaged startup catches synchronous imports and async failures, writes private diagnostics, shows error and exits',async t=>{
 const profile=fs.mkdtempSync(path.join(os.tmpdir(),'noscratch-fatal-'));t.after(()=>fs.rmSync(profile,{recursive:true,force:true}));
 for(const load of [()=>{throw Error("Cannot find module 'zod'");},async()=>{throw Error('async startup failure');}]){
  const calls:unknown[]=[];
  const app={getPath:()=>profile,whenReady:async()=>{calls.push('ready');},exit:(code?:number)=>{calls.push(['exit',code]);}};
  const dialog={showErrorBox:(title:string,detail:string)=>{calls.push(['dialog',title,detail]);}};
  assert.equal(await start({load,app,dialog,profile}),false);
  assert.ok(calls.some(c=>Array.isArray(c)&&c[0]==='dialog'));
  assert.deepEqual(calls.at(-1),['exit',1]);
  const log=path.join(profile,'startup-error.log');assert.equal(fs.statSync(log).mode&0o777,0o600);assert.match(fs.readFileSync(log,'utf8'),/startup|zod/);
 }
});
test('successful startup does not show an error or terminate',async()=>{
 // getPath/whenReady are required by the startup app type; the successful path must not use them.
 let called=0;
 assert.equal(await start({load:async()=>{called++;},app:{getPath:()=>assert.fail(),whenReady:()=>assert.fail(),exit:()=>assert.fail()},dialog:{showErrorBox:()=>assert.fail()}}),true);assert.equal(called,1);
});
