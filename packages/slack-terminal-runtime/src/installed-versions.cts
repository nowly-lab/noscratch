import * as fs from 'node:fs';import * as path from 'node:path';import {readPrivate} from './descriptor.cjs';import {z} from 'zod';
const Version=z.string().regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
const AppVersion=z.looseObject({version:z.unknown().optional()}),Install=z.looseObject({artifactId:z.unknown().optional()}),Manifest=z.looseObject({runtimeHash:z.unknown().optional(),version:z.unknown().optional()});
export type InstalledVersions={appVersion?:string;runtimeVersion?:string};
// Artifact inventories are public build metadata and can exceed the 1 MiB
// private-settings bound after bundling SDKs. Keep that settings guard intact.
function readArtifactManifest(file:string):unknown{
 const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
 try{const info=fs.fstatSync(fd);if(!info.isFile()||info.size>16*1024*1024||(process.getuid&&info.uid!==process.getuid()))throw Error('Unsafe artifact manifest');const value:unknown=JSON.parse(fs.readFileSync(fd,'utf8'));return value;}finally{fs.closeSync(fd);}
}
// A development service (pnpm dev) has no install record; the dev loop passes
// the checkout's own product version, and the extension built from the same
// checkout checks it. Never used for an installed profile.
function developmentRuntimeVersion(profile:string,env:NodeJS.ProcessEnv):string|undefined{
 if(env.NOSCRATCH_OFFLINE!=='1'||env.SLACK_TERMINAL_INSTALLED==='1'||fs.existsSync(path.join(profile,'service-install.json')))return undefined;
 const parsed=Version.safeParse(env.NOSCRATCH_DEV_RUNTIME_VERSION);return parsed.success?parsed.data:undefined;
}
export function readInstalledVersions(profile:string,env:NodeJS.ProcessEnv=process.env):InstalledVersions{
 const versions:InstalledVersions={};
 try{const app=AppVersion.parse(JSON.parse(readPrivate(path.join(profile,'app-version.json'))??'null'));versions.appVersion=Version.parse(app.version);}catch{}
 try{const install=Install.parse(JSON.parse(readPrivate(path.join(profile,'service-install.json'))??'null')),id=z.string().regex(/^[a-f0-9]{64}$/).parse(install.artifactId);const manifest=Manifest.parse(readArtifactManifest(path.join(profile,'runtime/versions',id,'artifact.json')));if(manifest.runtimeHash===id)versions.runtimeVersion=Version.parse(manifest.version);}catch{}
 if(!versions.runtimeVersion){const dev=developmentRuntimeVersion(profile,env);if(dev)versions.runtimeVersion=dev;}
 return versions;
}
