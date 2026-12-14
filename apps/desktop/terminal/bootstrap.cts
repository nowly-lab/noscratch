import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { execFile as execFileCallback, type ExecFileOptions } from 'node:child_process';
import { z } from 'zod';

const execFile = promisify(execFileCallback);
export type BootstrapRun = (file: string, args: string[], options: ExecFileOptions) => Promise<{ stdout: string }>;
export type BootstrapReceipt =
  | { state: 'development'; version: null }
  | { state: 'ready' | 'deferred'; version: string; code: string | null }
  | { state: 'error'; version: null; code: 'RUNTIME_SETUP_FAILED' };
const Receipt = z.object({ state: z.enum(['ready', 'deferred']), version: z.string(), code: z.unknown().optional() });

export async function bootstrapEmbeddedRuntime({artifact,profile,run=execFile}: {artifact: string; profile: string; run?: BootstrapRun}): Promise<BootstrapReceipt> {
 if(!path.isAbsolute(artifact)||!path.isAbsolute(profile))throw Error('ABSOLUTE_RUNTIME_PATH_REQUIRED');
 if(!fs.existsSync(path.join(artifact,'bootstrap.mjs')))return {state:'development',version:null};
 try{
  const result=await run(path.join(artifact,'bin/node'),[path.join(artifact,'bootstrap.mjs'),'--artifact',artifact,'--profile',profile],{timeout:60000,maxBuffer:256*1024,windowsHide:true});
  const line=result.stdout.trim().split('\n').at(-1);
  if(line===undefined)throw Error('INVALID_BOOTSTRAP_RECEIPT');
  const parsed=Receipt.safeParse(JSON.parse(line));
  if(!parsed.success)throw Error('INVALID_BOOTSTRAP_RECEIPT');
  const receipt=parsed.data;
  return {state:receipt.state,version:receipt.version,code:typeof receipt.code==='string'?receipt.code:null};
 }catch{return {state:'error',version:null,code:'RUNTIME_SETUP_FAILED'};}
}
