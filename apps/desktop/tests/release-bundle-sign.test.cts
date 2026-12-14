import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { z } from 'zod';
import { callable, importFile, shape } from './helpers/typed-loaders-a.cjs';
test('release signer ignores dependency symlinks and sealed runtime, signs nested bundles before root',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'noscratch-sign-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const bundle=path.join(dir,'Noscratch.app'),files=['Contents/MacOS/Noscratch','Contents/Frameworks/Helper.app/Contents/MacOS/Helper','Contents/Frameworks/Electron.framework/Versions/A/Electron','Contents/Resources/shared-runtime/bin/node'] as const;
 for(const name of files){const full=path.join(bundle,name);await fs.mkdir(path.dirname(full),{recursive:true});await fs.writeFile(full,Buffer.from('cffaedfe0000','hex'));}
 await fs.mkdir(path.join(bundle,'Contents/Resources/app'),{recursive:true});await fs.symlink('../shared-runtime',path.join(bundle,'Contents/Resources/app/node_modules'));
 await fs.writeFile(path.join(bundle,'Contents/Resources/plain.txt'),'not executable');
 const calls:{cmd:string;args:string[]}[]=[];const {signElectronBundle}=shape(z.object({signElectronBundle:callable}),await importFile(path.resolve(__dirname,'../release/sign-bundle.mts')));
 await signElectronBundle({bundle,identity:'test',entitlements:'entitlements.plist',run:(cmd:string,args:string[])=>calls.push({cmd,args})});
 const signed=calls.map(c=>c.args.at(-1));assert.equal(signed.length,6);assert.equal(signed.at(-1),bundle);
 assert.ok(signed.indexOf(path.join(bundle,files[1]))<signed.indexOf(path.join(bundle,'Contents/Frameworks/Helper.app')));
 assert.ok(signed.indexOf(path.join(bundle,files[2]))<signed.indexOf(path.join(bundle,'Contents/Frameworks/Electron.framework')));
 assert.equal(signed.some(x=>x?.includes('shared-runtime')||x?.includes('node_modules')),false);
 for(const c of calls){assert.equal(c.cmd,'/usr/bin/codesign');assert.ok(c.args.includes('--timestamp'));assert.ok(c.args.includes('runtime'));assert.ok(c.args.includes('entitlements.plist'));}
});
