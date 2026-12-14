import fs from 'node:fs/promises';
import path from 'node:path';
import {createRequire} from 'node:module';
import {execFileSync} from 'node:child_process';
import {validateReleaseConfig} from './release-config.mts';
import {z} from 'zod';

// Run-time loaded electron-builder internals: the guards claim only callability, and every
// result is validated before use (signatures cannot be checked at run time).
type Loose = (...args: unknown[]) => unknown;
function hasFunction<K extends string>(value: unknown, key: K): value is Record<K, Loose> {
 return typeof value==='object'&&value!==null&&key in value&&typeof Reflect.get(value,key)==='function';
}
const BlockMapInfo=z.object({sha512:z.string(),size:z.number()});

// Resolve the APIs from the installed electron-builder dependency graph rather
// than relying on undeclared top-level dependencies in a pnpm installation.
const require=createRequire(import.meta.url);
const builderRequire=createRequire(require.resolve('electron-builder'));
const libRequire=createRequire(builderRequire.resolve('app-builder-lib'));
const yaml: unknown=libRequire('js-yaml');
const blockmap: unknown=libRequire('./targets/blockmap/blockmap.js');
if(!hasFunction(yaml,'dump')||!hasFunction(blockmap,'buildBlockMap'))throw Error('Unsupported electron-builder release dependencies');
const yamlModule=yaml,blockmapModule=blockmap;
function dump(value: unknown): string {
 const text=yamlModule.dump(value);
 if(typeof text!=='string')throw Error('YAML dump did not return text');
 return text;
}
async function buildBlockMap(file: string, compressionFormat: 'gzip', output: string): Promise<z.infer<typeof BlockMapInfo>> {
 return BlockMapInfo.parse(await blockmapModule.buildBlockMap(file,compressionFormat,output));
}

export async function writeUpdaterConfig(resources: string, releaseConfig: unknown): Promise<void> {
 const config=validateReleaseConfig(releaseConfig);
 await fs.writeFile(path.join(resources,'app-update.yml'),dump({provider:'generic',url:config.feedUrl,updaterCacheDirName:'slack-terminal-updater'}));
}

export interface ReleaseMetadata {
 version: string;
 files: { url: string; sha512: string; size: number }[];
 path: string;
 sha512: string;
 releaseDate: string;
}
export async function finalizeReleaseArtifacts({out,version,identity,notaryProfile,run=(command,args)=>execFileSync(command,args,{stdio:'inherit'})}: {out: string; version: string; identity: string; notaryProfile: string; run?: (command: string, args: string[]) => unknown}): Promise<ReleaseMetadata> {
 const names=await fs.readdir(out),dmgs=names.filter(name=>name.endsWith('.dmg')),zips=names.filter(name=>name.endsWith('.zip'));
 const [dmgName]=dmgs;
 if(dmgs.length!==1||zips.length!==1||dmgName===undefined)throw Error('RELEASE_REQUIRES_ONE_DMG_AND_ZIP');
 // Builder metadata refers to bytes before final notarization/stapling. Remove
 // it first so a failed submission cannot leave a seemingly ready feed behind.
 for(const name of names.filter(name=>name.endsWith('.yml')||name.endsWith('.blockmap')))await fs.rm(path.join(out,name));
 const dmg=path.join(out,dmgName);
 await run('/usr/bin/codesign',['--force','--sign',identity,'--timestamp',dmg]);
 await run('/usr/bin/xcrun',['notarytool','submit',dmg,'--keychain-profile',notaryProfile,'--wait']);
 await run('/usr/bin/xcrun',['stapler','staple',dmg]);
 await run('/usr/bin/codesign',['--verify','--strict',dmg]);
 await run('/usr/bin/xcrun',['stapler','validate',dmg]);
 await run('/usr/sbin/spctl',['--assess','--type','open','--context','context:primary-signature',dmg]);
 const files: ReleaseMetadata['files']=[];
 for(const name of [...zips,...dmgs]){
  const file=path.join(out,name);
  const info=await buildBlockMap(file,'gzip',file+'.blockmap');
  files.push({url:name,sha512:info.sha512,size:(await fs.stat(file)).size});
 }
 const [first]=files;
 if(first===undefined)throw Error('RELEASE_REQUIRES_ONE_DMG_AND_ZIP');
 const metadata: ReleaseMetadata={version,files,path:first.url,sha512:first.sha512,releaseDate:new Date().toISOString()};
 await fs.writeFile(path.join(out,'latest-mac.yml'),dump(metadata));
 return metadata;
}
