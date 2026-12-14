import * as fs from 'node:fs';
import * as path from 'node:path';
import type { MacUpdater } from 'electron-updater';
import { createNativeUpdater, validateReleaseConfig, type ReleaseConfig, type UpdaterBackend, type UpdateStatus } from './updater.cjs';
import { bootstrapEmbeddedRuntime, type BootstrapReceipt } from './bootstrap.cjs';
import { prepareServiceUpdate, resumeServiceUpdate, ensureService } from '@slack-terminal/runtime/service-owner';
import { atomicWrite } from '@slack-terminal/runtime/descriptor';
import { offlineMode } from '@slack-terminal/runtime/observability';

function errorCode(error: unknown): unknown {return typeof error==='object'&&error!==null&&'code' in error?error.code:undefined;}
function hasMacUpdater(value: unknown): value is { MacUpdater: typeof MacUpdater } {
 return typeof value==='object'&&value!==null&&'MacUpdater' in value&&typeof value.MacUpdater==='function';
}
// electron-updater is loaded only when a valid installed release enables it.
function loadMacUpdater(config: ReleaseConfig): UpdaterBackend {
 const loaded: unknown=require('electron-updater');
 if(!hasMacUpdater(loaded))throw Error('RELEASE_UPDATER_UNAVAILABLE');
 if(!config.feedUrl)throw Error('RELEASE_FEED_REQUIRED');
 return new loaded.MacUpdater({provider:'generic',url:config.feedUrl});
}
export interface LoadedReleaseConfig { config: ReleaseConfig; unavailableCode: string | null }
export function readReleaseConfig({filename,appVersion,readFile=fs.readFileSync}: {filename: string; appVersion: string; readFile?: (filename: string, encoding: 'utf8') => string}): LoadedReleaseConfig {
 const fallback: ReleaseConfig={version:1,mode:'development',appVersion,feedUrl:null,storeUrl:null};
 try{return {config:validateReleaseConfig(JSON.parse(readFile(filename,'utf8'))),unavailableCode:null};}
 catch(error){return {config:fallback,unavailableCode:errorCode(error)==='ENOENT'?'DEVELOPMENT_BUILD':'RELEASE_CONFIG_INVALID'};}
}
export interface NativeUpdatesApp {
 isPackaged: boolean;
 getVersion?: () => string;
 isInApplicationsFolder?: () => boolean;
}
type RuntimeSetup = BootstrapReceipt | { state: 'unavailable'; version: null; code: 'MOVE_TO_APPLICATIONS' };
export type NativeUpdatesStatus = UpdateStatus & { runtimeState: RuntimeSetup['state']; runtimeVersion: string | null; pendingRuntimeVersion: string | null; runtimeCode: string | null };
export interface NativeUpdatesOptions {
 app: NativeUpdatesApp;
 profile: string;
 resourcesPath?: string | undefined;
 onState?: (status: NativeUpdatesStatus) => void;
 beforeInstall?: () => Promise<void>;
 onInstallFailure?: () => Promise<void>;
 loadUpdater?: (config: ReleaseConfig) => UpdaterBackend;
 readConfig?: typeof readReleaseConfig;
 bootstrap?: typeof bootstrapEmbeddedRuntime;
 prepareUpdate?: typeof prepareServiceUpdate;
 resumeUpdate?: typeof resumeServiceUpdate;
 ensure?: typeof ensureService;
 runtimeRetryMs?: number;
 /** Offline mode (`pnpm dev`): no update feed, no store link, whatever the release config says. */
 offline?: boolean;
}
export interface NativeUpdates {
 status(): NativeUpdatesStatus;
 action(action: unknown): Promise<unknown>;
 start(): (() => void) | undefined;
 storeUrl: string | null;
}
export async function createNativeUpdates({app,profile,resourcesPath,onState=()=>{},beforeInstall=async()=>{},onInstallFailure=async()=>{},loadUpdater=loadMacUpdater,readConfig=readReleaseConfig,bootstrap=bootstrapEmbeddedRuntime,prepareUpdate=prepareServiceUpdate,resumeUpdate=resumeServiceUpdate,ensure=ensureService,runtimeRetryMs=30000,offline=offlineMode()}: NativeUpdatesOptions): Promise<NativeUpdates> {
 const loaded=readConfig({filename:path.join(__dirname,'../release-config.json'),appVersion:app.getVersion?.()||'0.5.0'}),config: ReleaseConfig=offline?{...loaded.config,mode:'development',feedUrl:null,storeUrl:null}:loaded.config;
 let unavailableCode=offline?'DEVELOPMENT_BUILD':loaded.unavailableCode;
 const releaseValid=config.mode==='release'&&app.isPackaged&&config.appVersion===app.getVersion?.();
 let locationAllowed=true;
 if(releaseValid){
  // Electron owns this verdict; neither renderer input nor paths guessed from
  // a mounted DMG may enable an updater that cannot replace its own app.
  try{locationAllowed=app.isInApplicationsFolder?.()===true;}catch{locationAllowed=false;}
  if(!locationAllowed)unavailableCode='MOVE_TO_APPLICATIONS';
 }
 let setup: RuntimeSetup=locationAllowed?{state:'development',version:null}:{state:'unavailable',version:null,code:'MOVE_TO_APPLICATIONS'};
 if(locationAllowed){
  try{// Offline (pnpm dev) Electron reports its own version; the product version comes from the dev release config.
  atomicWrite(path.join(profile,"app-version.json"),{version:offline?config.appVersion:app.getVersion?.()||config.appVersion});}catch{/* Display metadata must not block startup. */}
  if(resourcesPath)setup=await bootstrap({artifact:path.join(resourcesPath,'shared-runtime'),profile});
 }
 let updater: UpdaterBackend | undefined;
 if(releaseValid&&locationAllowed){
  try{updater=loadUpdater(config);}catch{unavailableCode='RELEASE_UPDATER_UNAVAILABLE';}
 }else if(config.mode==='release'&&!releaseValid){unavailableCode='RELEASE_CONFIG_INVALID';}
 let admittedUpdateId: string | undefined;
 const setupCode=(): string|null=>'code' in setup?setup.code:null;
 const status=(): NativeUpdatesStatus=>({...control.status(),runtimeState:setup.state,runtimeVersion:setup.state==='ready'?setup.version:null,pendingRuntimeVersion:setup.state==='deferred'?setup.version:null,runtimeCode:setupCode()||null});
 const control=createNativeUpdater({config,updater,unavailableCode,prepare:async()=>{const result=await prepareUpdate({profile});admittedUpdateId=result.status==='ready'?result.updateId:undefined;return result;},publish:()=>onState(status()),resume:async()=>{try{if(admittedUpdateId)await resumeUpdate({profile,updateId:admittedUpdateId});else await ensure({profile});admittedUpdateId=undefined;}finally{await onInstallFailure();}},beforeInstall});
 return {status,action:action=>control.action(action),start(){
  let stopped=false,retryTimer: NodeJS.Timeout | undefined,updateTimer: NodeJS.Timeout | undefined;
  const retryable=(): boolean=>setup.state==='deferred'&&['ACTIVE_SESSIONS','SERVICE_BUSY','SERVICE_RUNNING','UNSUPPORTED'].includes(setupCode()??'');
  const schedule=(): void=>{if(stopped||!retryable()||!resourcesPath)return;const resources=resourcesPath;retryTimer=setTimeout(async()=>{
   try{const next=await bootstrap({artifact:path.join(resources,'shared-runtime'),profile});if(stopped)return;setup=next;onState(status());}catch{/* Preserve the prior deferred state and try again. */}
   schedule();
  },runtimeRetryMs);retryTimer.unref?.();};
  schedule();
  if(config.mode==='release'&&updater){updateTimer=setTimeout(()=>void control.action('check'),10000);updateTimer.unref?.();}
  if(!retryTimer&&!updateTimer)return;
  return ()=>{stopped=true;clearTimeout(retryTimer);clearTimeout(updateTimer);};
 },storeUrl:config.storeUrl};
}
