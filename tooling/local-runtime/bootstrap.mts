import path from 'node:path';import os from 'node:os';import {fileURLToPath} from 'node:url';
import {installRuntime,restoreRuntime,loadRuntimeModule,isDescriptorModule,isServiceOwnerModule,isExtensionOriginsModule,type InstallOptions,type InstallReceipt,type RestoreOptions} from './install.mts';import {verifyArtifact,field,errorCode} from './build.mts';
export type BootstrapOwner={statusService(options:{profile:string}):Promise<object|null>;readServiceUpdate?(options:{profile:string}):object|null;prepareServiceUpdate?(options:{profile:string}):Promise<{status:string}>};
export type BootstrapResult={state:'ready'|'deferred';version:string|undefined;code?:string|null};
export type BootstrapOptions={artifact:string;profile:string;install?:(options:InstallOptions)=>Promise<Pick<InstallReceipt,'status'>&{reason?:string}>;restore?:(options:RestoreOptions)=>Promise<unknown>;prepare?:(options:{profile:string})=>Promise<{status:string}>;verify?:(artifact:string)=>Promise<{version?:string;runtimeHash:string}>;hostDirectory?:string;home?:string;extensionOrigins?:(home:string)=>string[];owner?:BootstrapOwner;readState?:(file:string)=>string|null};
const parse=(raw:string|null):unknown=>{if(!raw)return null;const value:unknown=JSON.parse(raw);return value;};
export async function bootstrapRuntime({artifact,profile,install=installRuntime,restore=restoreRuntime,prepare,verify=verifyArtifact,hostDirectory,home=os.homedir(),extensionOrigins,owner:injectedOwner,readState}:BootstrapOptions):Promise<BootstrapResult>{
 if(!path.isAbsolute(artifact)||!path.isAbsolute(profile))throw Error('ABSOLUTE_RUNTIME_PATH_REQUIRED');
 const manifest=await verify(artifact);
 const owner:BootstrapOwner=injectedOwner||loadRuntimeModule(artifact,'@slack-terminal/runtime/service-owner',isServiceOwnerModule),read=readState||loadRuntimeModule(artifact,'@slack-terminal/runtime/descriptor',isDescriptorModule).readPrivate;
 const hosts=hostDirectory||path.join(os.homedir(),'Library/Application Support/Google/Chrome/NativeMessagingHosts');
 let transaction:unknown;
 try{transaction=parse(read(path.join(profile,'runtime-installing.json')));}catch{return {state:'deferred',version:manifest.version,code:'RECOVERY_REQUIRED'};}
 if(transaction){
  const recorded=field(transaction,'backup'),backup=typeof recorded==='string'?path.resolve(recorded):'',relative=path.relative(path.join(profile,'runtime-backups'),backup);
  if(!backup||!relative||relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))return {state:'deferred',version:manifest.version,code:'RECOVERY_REQUIRED'};
  try{await restore({artifact,profile,backup,hostDirectory:hosts});}catch{return {state:'deferred',version:manifest.version,code:'RECOVERY_REQUIRED'};}
 }
 let pendingUpdate:unknown;
 try{pendingUpdate=owner.readServiceUpdate?owner.readServiceUpdate({profile}):read(path.join(profile,'service-update.json'));}catch{return {state:'deferred',version:manifest.version,code:'RECOVERY_REQUIRED'};}
 let active:unknown,host:unknown;
 try{active=parse(read(path.join(profile,'runtime-active.json')));host=parse(read(path.join(hosts,'com.nowly.slack_terminal.json')));}catch{}
 const origins=field(host,'allowed_origins'),expected=(extensionOrigins||(h=>loadRuntimeModule(artifact,'@slack-terminal/runtime/extension-origins',isExtensionOriginsModule).fixedExtensionOrigins(h)))(home);
 // The registration must carry every fixed allowed origin; the running service adds and removes the
 // origins of Noscratch extensions it discovers in Chrome. Extra well-formed origins are not a reason to
 // reinstall: the native host checks the live allowed list on every launch.
 const sameOrigins=Array.isArray(origins)&&origins.every(origin=>typeof origin==='string'&&/^chrome-extension:\/\/[a-p]{32}\/$/.test(origin))&&expected.every(origin=>origins.includes(origin));
 if(!pendingUpdate && field(active,'artifactId')===manifest.runtimeHash && field(host,'name')==='com.nowly.slack_terminal' && field(host,'path')===path.join(profile,'bin/chrome-native-host') && sameOrigins)return {state:'ready',version:manifest.version};
 const running=await owner.statusService({profile});
 if(running){
  const prepareUpdate=prepare||owner.prepareServiceUpdate;
  let result:{status:string};try{if(!prepareUpdate)throw Error('SERVICE_UPDATE_PREPARATION_UNAVAILABLE');result=await prepareUpdate({profile});}catch(error){return {state:'deferred',version:manifest.version,code:errorCode(error)==='UNSUPPORTED'?'UNSUPPORTED':'SERVICE_BUSY'};}
  if(result.status!=='ready')return {state:'deferred',version:manifest.version,code:'ACTIVE_SESSIONS'};
 }
 // This entry is only invoked by the new management app; it never owns PTYs.
 // The external installer retains the conservative legacy-process safeguard.
 const receipt=await install({artifact,profile,hostDirectory:hosts,home,activate:true,legacySessionCheck:async()=>false});
 return {state:receipt.status==='active'?'ready':'deferred',version:manifest.version,code:receipt.status==='active'?null:receipt.reason};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const args=process.argv.slice(2);const value=(key:string):string=>{const result=args[args.indexOf(key)+1];if(result===undefined)throw Error('BOOTSTRAP_ARGUMENTS_REQUIRED');return result;};if(!args.includes('--artifact')||!args.includes('--profile'))throw Error('BOOTSTRAP_ARGUMENTS_REQUIRED');
 console.log(JSON.stringify(await bootstrapRuntime({artifact:value('--artifact'),profile:value('--profile')})));
}
