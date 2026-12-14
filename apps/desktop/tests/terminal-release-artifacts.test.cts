import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import * as zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { z } from 'zod';
import { callable, type Constructor, importFile, isConstructor, requireUntyped, resolveFrom, shape } from './helpers/typed-loaders-a.cjs';
const builderRequire=createRequire(resolveFrom('electron-builder'));const yaml=shape(z.object({load:callable}),requireUntyped('js-yaml',builderRequire.resolve('app-builder-lib')));
// artifacts.mts is ESM tooling run by Node type stripping; only the members used are checked.
const artifacts=async()=>shape(z.object({writeUpdaterConfig:callable,finalizeReleaseArtifacts:callable}),await importFile(path.resolve(__dirname,'../release/artifacts.mts')));
type Run=(command:string,args:string[])=>Promise<void>;
async function fixture(t:TestContext){const dir=await fs.mkdtemp(path.join(os.tmpdir(),'release-artifacts-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));return dir;}
test('prepackaged resources initialize the real updater download cache without Electron',async t=>{
 const resources=await fixture(t);const {writeUpdaterConfig}=await artifacts();
 await writeUpdaterConfig(resources,{version:1,mode:'release',appVersion:'0.5.0',feedUrl:'https://example.com/releases/',storeUrl:null});
 const {AppUpdater}=shape(z.object({AppUpdater:z.custom<Constructor>(isConstructor)}),requireUntyped('electron-updater/out/AppUpdater.js'));const updater=shape(z.object({getOrCreateDownloadHelper:callable}),new AppUpdater(undefined,{version:'0.5.0',name:'Slack Terminal',isPackaged:true,appUpdateConfigPath:path.join(resources,'app-update.yml'),baseCachePath:path.join(resources,'cache')}));Object.assign(updater,{logger:null});
 const helper=shape(z.object({cacheDir:z.unknown().optional()}),await updater.getOrCreateDownloadHelper());assert.equal(helper.cacheDir,path.join(resources,'cache','slack-terminal-updater'));
 const config=shape(z.object({provider:z.unknown().optional(),url:z.unknown().optional()}),yaml.load(await fs.readFile(path.join(resources,'app-update.yml'),'utf8')));assert.equal(config.provider,'generic');assert.equal(config.url,'https://example.com/releases/');
});
const Info=z.object({version:z.unknown().optional(),path:z.unknown().optional(),sha512:z.unknown().optional(),files:z.array(z.object({url:z.string(),sha512:z.unknown().optional(),size:z.unknown().optional()})).min(1)});
const Blockmap=z.object({files:z.array(z.object({sizes:z.array(z.number())})).min(1)});
test('final DMG signing and stapling finish before regenerating byte-exact update metadata and blockmaps',async t=>{
 const dir=await fixture(t),dmg=path.join(dir,'Slack-Terminal-0.5.0-arm64.dmg'),zip=path.join(dir,'Slack-Terminal-0.5.0-arm64.zip');await fs.writeFile(dmg,'disk image');await fs.writeFile(zip,'zipped app');await fs.writeFile(path.join(dir,'latest-mac.yml'),'stale');
 const {finalizeReleaseArtifacts}=await artifacts();const calls:string[][]=[];
 const run:Run=async(command,args)=>{calls.push([command,...args]);if(command==='/usr/bin/codesign'&&args[0]==='--force')await fs.appendFile(dmg,'SIGNED');if(args[0]==='stapler'&&args[1]==='staple')await fs.appendFile(dmg,'STAPLED');};
 await finalizeReleaseArtifacts({out:dir,version:'0.5.0',identity:'Developer ID Application: Fixture (0123456789)',notaryProfile:'fixture-profile',run});
 assert.deepEqual(calls.map(c=>[path.basename(c[0]??''),c[1],c[2]]),[['codesign','--force','--sign'],['xcrun','notarytool','submit'],['xcrun','stapler','staple'],['codesign','--verify','--strict'],['xcrun','stapler','validate'],['spctl','--assess','--type']]);
 assert.ok(calls[1]?.includes('--wait'));assert.ok(calls[1]?.includes('fixture-profile'));
 const info=shape(Info,yaml.load(await fs.readFile(path.join(dir,'latest-mac.yml'),'utf8')));assert.equal(info.version,'0.5.0');assert.equal(info.path,path.basename(zip));assert.equal(info.files.length,2);
 for(const file of info.files){const bytes=await fs.readFile(path.join(dir,file.url));assert.equal(file.sha512,crypto.createHash('sha512').update(bytes).digest('base64'));assert.equal(file.size,bytes.length);const map=shape(Blockmap,JSON.parse(zlib.gunzipSync(await fs.readFile(path.join(dir,file.url+'.blockmap'))).toString()));assert.equal(map.files[0]?.sizes.reduce((a,b)=>a+b,0),bytes.length);}
 assert.equal(info.sha512,info.files[0]?.sha512);
});
test('notary rejection prevents metadata from certifying incomplete release artifacts',async t=>{
 const dir=await fixture(t);await fs.writeFile(path.join(dir,'release.dmg'),'dmg');await fs.writeFile(path.join(dir,'release.zip'),'zip');await fs.writeFile(path.join(dir,'latest-mac.yml'),'stale builder metadata');
 const {finalizeReleaseArtifacts}=await artifacts();const run:Run=async(command,args)=>{if(args[0]==='notarytool')throw Error('REJECTED');};await assert.rejects(Promise.resolve(finalizeReleaseArtifacts({out:dir,version:'0.5.0',identity:'identity',notaryProfile:'profile',run})),/REJECTED/);await assert.rejects(fs.access(path.join(dir,'latest-mac.yml')),/ENOENT/);
});
