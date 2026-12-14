import fs from 'node:fs/promises';
import path from 'node:path';
import {execFileSync, type ExecFileSyncOptions} from 'node:child_process';

// osx-sign's recursive stat walker follows dependency symlinks before applying
// ignore rules. Walk the Electron skeleton with lstat instead; the runtime has
// already been signed and sealed by signRuntimePayload.
export async function signElectronBundle({bundle,identity,entitlements,run=execFileSync}: {bundle: string; identity: string; entitlements: string; run?: (file: string, args: string[], options: ExecFileSyncOptions) => unknown}): Promise<void> {
 const excluded=new Set([
  path.join(bundle,'Contents/Resources/shared-runtime'),
  path.join(bundle,'Contents/Resources/app/node_modules'),
 ]);
 const magic=new Set(['cffaedfe','cefaedfe','feedfacf','feedface','cafebabe','bebafeca','cafebabf','bfbafeca']);
 const sign=(file: string): unknown=>run('/usr/bin/codesign',['--force','--sign',identity,'--options','runtime','--timestamp','--entitlements',entitlements,file],{stdio:'inherit'});
 async function visit(file: string): Promise<void> {
  if(excluded.has(file))return;
  const stat=await fs.lstat(file);
  if(stat.isSymbolicLink())return;
  if(stat.isDirectory()) {
   for(const child of (await fs.readdir(file)).sort())await visit(path.join(file,child));
   if(file.endsWith('.app')||file.endsWith('.framework'))sign(file);
  } else if(stat.isFile()) {
   const handle=await fs.open(file,'r');let header='';
   try {const bytes=Buffer.alloc(4);await handle.read(bytes,0,4,0);header=bytes.toString('hex');}
   finally {await handle.close();}
   if(magic.has(header))sign(file);
  }
 }
 await visit(bundle);
}
