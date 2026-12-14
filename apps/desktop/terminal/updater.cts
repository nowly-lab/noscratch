import { z } from 'zod';

const stable=z.string().regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
const https=z.string().url().refine(value=>{const u=new URL(value);return u.protocol==='https:'&&!u.username&&!u.password&&!u.search&&!u.hash;});
const Config=z.strictObject({version:z.literal(1),mode:z.enum(['development','release']),appVersion:stable,feedUrl:https.nullable(),storeUrl:https.refine(value=>new URL(value).hostname==='chromewebstore.google.com'&&new URL(value).pathname.startsWith('/detail/')).nullable()});
export type ReleaseConfig = z.infer<typeof Config>;
export function validateReleaseConfig(raw: unknown): ReleaseConfig {const config=Config.parse(raw);if(config.mode==='release'&&!config.feedUrl)throw Error('RELEASE_FEED_REQUIRED');return config;}
function newer(candidate: string,current: string): boolean {if(!stable.safeParse(candidate).success)return false;const a=candidate.split('.').map(Number),b=current.split('.').map(Number);for(let i=0;i<3;i++){if(a[i]!==b[i])return a[i]>b[i];}return false;}
function errorCode(error: unknown): unknown {return typeof error==='object'&&error!==null&&'code' in error?error.code:undefined;}

export type UpdateAction = 'check' | 'download' | 'install';
export type UpdatePhase = 'unavailable'|'unchecked'|'checking'|'current'|'available'|'downloading'|'downloaded'|'deferred'|'installing'|'error';
export interface UpdateState { state: UpdatePhase; appVersion: string; version: string|null; percent: number; code: string|null; storeUrl: string|null }
export type UpdateStatus = UpdateState & { canInstall: boolean };
/** The electron-updater surface this controller drives (MacUpdater in production). */
export interface UpdaterBackend {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  allowDowngrade: boolean;
  allowPrerelease: boolean;
  on(event: 'update-available' | 'update-downloaded', listener: (info: { version: string }) => void): unknown;
  on(event: 'download-progress', listener: (info: { percent: number }) => void): unknown;
  on(event: 'update-not-available' | 'error', listener: () => void): unknown;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent: boolean, isForceRunAfter: boolean): void;
}
export interface NativeUpdaterOptions {
  config: unknown;
  updater?: UpdaterBackend | undefined;
  prepare: () => Promise<{ status: string }>;
  publish?: (status: UpdateStatus) => void;
  resume?: () => Promise<void>;
  beforeInstall?: () => Promise<void>;
  unavailableCode?: string | null | undefined;
}
export interface NativeUpdater {
  status(): UpdateStatus;
  action(action: unknown): Promise<unknown>;
}
interface InstallAttempt { failed: boolean; phase: 'preparing' | 'native'; recovering: Promise<void> | null }

export function createNativeUpdater({config:raw,updater,prepare,publish=()=>{},resume=async()=>{},beforeInstall=async()=>{},unavailableCode}: NativeUpdaterOptions): NativeUpdater {
 const config=validateReleaseConfig(raw),enabled=config.mode==='release'&&!!updater;
 let state: UpdateState={state:enabled?'unchecked':'unavailable',appVersion:config.appVersion,version:null,percent:0,code:enabled?null:unavailableCode||(config.mode==='release'?'RELEASE_UPDATER_UNAVAILABLE':'DEVELOPMENT_BUILD'),storeUrl:config.storeUrl},checking: Promise<unknown>|null|undefined,installing: Promise<void>|null|undefined,attempt: InstallAttempt|null|undefined,downloading=false,downloaded=false;
 const status=(): UpdateStatus=>({...state,canInstall:enabled&&downloaded&&!installing&&state.state!=='installing'});
 const change=(next: Partial<UpdateState>): void=>{state={...state,...next};publish(status());};
 const error=(code?: unknown): void=>change({state:'error',code:code==='UNSUPPORTED'?'UNSUPPORTED':'UPDATE_FAILED'});
 const recover=(current: InstallAttempt): Promise<void>=>{if(current.recovering)return current.recovering;current.recovering=(async()=>{try{await resume();}catch{/* management offers explicit recovery */}finally{if(attempt===current){attempt=null;installing=null;publish(status());}}})();return current.recovering;};
 if(enabled&&updater){
  updater.autoDownload=false;updater.autoInstallOnAppQuit=false;updater.allowDowngrade=false;updater.allowPrerelease=false;
  updater.on('update-available',info=>{if(installing||!newer(info.version,config.appVersion)||downloading)return;if(state.version!==info.version){downloaded=false;downloading=false;}change({state:downloaded?'downloaded':'available',version:info.version,code:null,percent:0});});
  updater.on('update-not-available',()=>{if(!downloaded&&!installing)change({state:'current',version:null,code:null});});
  updater.on('download-progress',info=>{if(downloading&&Number.isFinite(info.percent))change({state:'downloading',percent:Math.min(100,Math.max(0,Math.round(info.percent)))});});
  updater.on('update-downloaded',info=>{if(!newer(info.version,config.appVersion)||info.version!==state.version||installing)return;downloading=false;downloaded=true;change({state:'downloaded',version:info.version,percent:100,code:null});});
  updater.on('error',()=>{downloading=false;error();if(attempt){attempt.failed=true;if(attempt.phase==='native')void recover(attempt);}});
 }
 async function check(): Promise<unknown>{if(!enabled||!updater||checking||installing||downloading||downloaded)return checking;const backend=updater;change({state:'checking',code:null});checking=Promise.resolve().then(()=>backend.checkForUpdates()).catch(()=>error()).finally(()=>{checking=null;if(state.state==='checking')change({state:'unchecked'});});return checking;}
 async function download(): Promise<void>{if(!enabled||!updater||downloading||downloaded||installing||!state.version||!['available','error'].includes(state.state))return;downloading=true;change({state:'downloading',percent:0,code:null});try{await updater.downloadUpdate();}catch{downloading=false;error();}}
 async function install(): Promise<void|null|undefined>{
  if(!enabled||!updater||!downloaded||installing)return installing;
  const backend=updater;
  const current: InstallAttempt={failed:false,phase:'preparing',recovering:null};attempt=current;
  installing=(async()=>{
   try{
    change({state:'installing',code:null});const verdict=await prepare();
    if(current.failed){if(verdict.status==='ready')await recover(current);return;}
    if(verdict.status!=='ready'){change({state:'deferred',code:'ACTIVE_SESSIONS'});return;}
    await beforeInstall();
    if(current.failed){await recover(current);return;}
    current.phase='native';await backend.quitAndInstall(false,true);
    if(current.failed)await recover(current);
   }catch(e){current.failed=true;error(errorCode(e));await recover(current);}
   finally{if(state.state!=='installing'&&!current.recovering){if(attempt===current)attempt=null;installing=null;publish(status());}}
  })();return installing;
 }
 return {status,action(action){if(action==='check')return check();if(action==='download')return download();if(action==='install')return install();return Promise.reject(Error('INVALID_UPDATE_ACTION'));}};
}
