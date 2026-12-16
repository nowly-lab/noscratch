import { test } from 'node:test';import assert from 'node:assert/strict';import * as fs from 'node:fs';import * as os from 'node:os';import * as path from 'node:path';
import { resolveLlmPath } from '../src/llm-readiness.cjs';
import { isNoscratchRunning, developmentAppMain } from '../src/app-presence.cjs';
const codeOf=(e: unknown): unknown=>typeof e==='object'&&e!==null&&'code' in e?e.code:undefined;
test('removed pinned Claude version is replaced by current same-engine executable; no engine fallback',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'llm-path-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const current=path.join(dir,'claude');fs.writeFileSync(current,'#!/bin/sh\nexit 0\n',{mode:0o700});
 fs.writeFileSync(path.join(dir,'service-install.json'),JSON.stringify({claudePath:path.join(dir,'removed-version'),codexPath:null}),{mode:0o600});
 assert.equal(resolveLlmPath({profile:dir,llm:'claude',searchPath:dir,home:dir}),current);
 assert.throws(()=>resolveLlmPath({profile:dir,llm:'codex',searchPath:dir,home:dir}),e=>codeOf(e)==='CODEX_UNAVAILABLE');
});
test('Mac app presence excludes Electron helpers and reads process status without executing a shell',()=>{
 let inspected: { file: string; args: string[] } | undefined;
 assert.equal(isNoscratchRunning({inspect:(file,args)=>{inspected={file,args};return '/Applications/Noscratch.app/Contents/MacOS/Noscratch\n';}}),true);
 assert.equal(inspected?.file,'/bin/ps');assert.equal(inspected?.args.includes('-o'),true);
 assert.equal(isNoscratchRunning({inspect:()=>'/Applications/Noscratch.app/Contents/Frameworks/Noscratch Helper.app/Contents/MacOS/Noscratch Helper\n'}),false);
 assert.equal(isNoscratchRunning({inspect:()=>{throw Error('unavailable');}}),false);
});
test('development mode counts only this checkout loop Electron as the Mac app',()=>{
 const main='/r/my checkout/.dwarf/terminal/dev-build/main.cjs';
 const electron='/r/my checkout/node_modules/.pnpm/electron@43.8.4/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron';
 const ps=(line: string)=>()=>line+'\n';
 assert.equal(isNoscratchRunning({inspect:ps(`${electron} ${main}`),developmentMain:main}),true);
 assert.equal(isNoscratchRunning({inspect:ps(`${electron} ${main} --inspect`),developmentMain:main}),true);
 assert.equal(isNoscratchRunning({inspect:ps(`${electron} ${main}`)}),false);
 assert.equal(isNoscratchRunning({inspect:ps(`${electron} /other/.dwarf/terminal/dev-build/main.cjs`),developmentMain:main}),false);
 assert.equal(isNoscratchRunning({inspect:ps(`${electron} ${main}.bak`),developmentMain:main}),false);
 assert.equal(isNoscratchRunning({inspect:ps(`/r/my checkout/node_modules/electron/dist/Electron.app/Contents/Frameworks/Electron Helper (Renderer).app/Contents/MacOS/Electron Helper (Renderer) --type=renderer ${main}`),developmentMain:main}),false);
 assert.equal(isNoscratchRunning({inspect:ps(`/usr/bin/node ${main}`),developmentMain:main}),false);
 assert.equal(isNoscratchRunning({inspect:ps('/Applications/Noscratch.app/Contents/MacOS/Noscratch'),developmentMain:main}),true);
 const nested='/r/Tools/Electron.app/Contents/MacOS/Electron checkout/.dwarf/terminal/dev-build/main.cjs';
 assert.equal(isNoscratchRunning({inspect:ps(`/r/x/Electron.app/Contents/MacOS/Electron ${nested}`),developmentMain:nested}),true);
});
test('the development app path is used only for an offline, uninstalled checkout profile',t=>{
 const profile=fs.mkdtempSync(path.join(os.tmpdir(),'app-presence-'));t.after(()=>fs.rmSync(profile,{recursive:true,force:true}));
 const main='/r/.dwarf/terminal/dev-build/main.cjs';
 assert.equal(developmentAppMain(profile,{NOSCRATCH_OFFLINE:'1',NOSCRATCH_DEV_APP_MAIN:main}),main);
 assert.equal(developmentAppMain(profile,{NOSCRATCH_DEV_APP_MAIN:main}),undefined);
 assert.equal(developmentAppMain(profile,{NOSCRATCH_OFFLINE:'1',SLACK_TERMINAL_INSTALLED:'1',NOSCRATCH_DEV_APP_MAIN:main}),undefined);
 assert.equal(developmentAppMain(profile,{NOSCRATCH_OFFLINE:'1',NOSCRATCH_DEV_APP_MAIN:'relative/main.cjs'}),undefined);
 fs.writeFileSync(path.join(profile,'service-install.json'),'{}');
 assert.equal(developmentAppMain(profile,{NOSCRATCH_OFFLINE:'1',NOSCRATCH_DEV_APP_MAIN:main}),undefined);
});
