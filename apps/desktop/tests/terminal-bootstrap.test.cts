import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { bootstrapEmbeddedRuntime, type BootstrapRun } from '../terminal/bootstrap.cjs';
test('packaged first-run invokes bundled Node/installer with exact paths; malformed failure stays actionable',async t=>{const root=await fs.mkdtemp(path.join(os.tmpdir(),'bootstrap-ui-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));await fs.writeFile(path.join(root,'bootstrap.mjs'),'');let calls:Parameters<BootstrapRun>[]=[];const options={artifact:root,profile:path.join(root,'profile'),run:async(...args:Parameters<BootstrapRun>)=>{calls.push(args);return {stdout:JSON.stringify({state:'ready',version:'0.5.0'})};}};assert.deepEqual(await bootstrapEmbeddedRuntime(options),{state:'ready',version:'0.5.0',code:null});assert.equal(calls[0]?.[0],path.join(root,'bin/node'));assert.deepEqual(calls[0]?.[1],[path.join(root,'bootstrap.mjs'),'--artifact',root,'--profile',options.profile]);const failed=await bootstrapEmbeddedRuntime({...options,run:async()=>({stdout:'not json'})});assert.equal('code' in failed?failed.code:undefined,'RUNTIME_SETUP_FAILED');});
