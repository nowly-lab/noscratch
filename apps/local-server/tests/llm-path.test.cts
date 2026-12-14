import { test } from 'node:test';import assert from 'node:assert/strict';import * as fs from 'node:fs';import * as os from 'node:os';import * as path from 'node:path';
import { resolveLlmPath } from '../src/llm-readiness.cjs';
import { isNoscratchRunning } from '../src/app-presence.cjs';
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
