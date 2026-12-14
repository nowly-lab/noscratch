import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
const codes=new Set<unknown>(['DIAGNOSTIC_TEST','INTERNAL_ERROR','RENDERER_ERROR','UNHANDLED_REJECTION','PROCESS_ERROR','CONNECTION_PENDING','CONNECTION_LOST','CAPTURE_UNAVAILABLE','CAPTURE_TIMEOUT','AUTH_FAILED','UPGRADE_REQUIRED','STOPPED','UPDATE_PENDING','START_TIMEOUT','TEARDOWN_FAILED','CODEX_UNAVAILABLE','CLAUDE_UNAVAILABLE','RUNTIME_SETUP_FAILED']);
const surfaces=new Set<unknown>(['native','renderer','runtime','extension']);
const operations=new Set<unknown>(['connect','list','attach','detach','control','release','input','resize','stop','create','reply-start','reply-rebind','reply-preferences','initialize','startup','update','unknown']);
export type DiagnosticTags={code:string;surface:string;operation:string};
export const POSTHOG_CAPTURE_URL='https://us.i.posthog.com/i/v0/e/';
// Offline mode (`pnpm dev` sets NOSCRATCH_OFFLINE=1): nothing the product owns may leave this Mac,
// whatever token the environment, profile or artifact carries.
export const OFFLINE_ENV='NOSCRATCH_OFFLINE';
// Chromium (Electron windows) resolves no host name but loopback in offline mode.
export const OFFLINE_HOST_RESOLVER_RULES='MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost';
export function offlineMode(env:Record<string,string|undefined>=process.env):boolean{return env[OFFLINE_ENV]==='1';}
const TOKEN=/^phc_[A-Za-z0-9]+$/;
// The only event PostHog receives: an anonymous $exception rebuilt from allow-listed metadata.
export type SanitizedEvent=DiagnosticTags&{distinct_id:string;$process_person_profile:false;$geoip_disable:true;$exception_list:[{type:'NoscratchError';value:string;mechanism:{handled:true;synthetic:true}}];$exception_fingerprint:string;$exception_release?:string;app_version?:string;product:'noscratch'};
export type RawEvent={release?:unknown;tags?:Record<string,unknown>|null};
const text=(value:unknown):string=>typeof value==='string'?value:'';
export function sanitizeEvent(event:RawEvent,distinctId:string=randomUUID()):SanitizedEvent|null{
 const t=event.tags||{};if(!codes.has(t.code)||!surfaces.has(t.surface)||!operations.has(t.operation))return null;
 const code=text(t.code),surface=text(t.surface),operation=text(t.operation),release=text(event.release);
 // Rebuild rather than redact: no bodies, output, paths, credentials, user,
 // request, environment, breadcrumbs, stack or raw exception can cross this boundary.
 // A random distinct_id without a person profile and disabled GeoIP keep events anonymous;
 // the project discards the transport IP (anonymize_ips).
 const version=/^noscratch@(\d+\.\d+\.\d+)$/.exec(release)?.[1];
 return {distinct_id:distinctId,$process_person_profile:false,$geoip_disable:true,$exception_list:[{type:'NoscratchError',value:'Noscratch '+code,mechanism:{handled:true,synthetic:true}}],$exception_fingerprint:['noscratch',code,surface,operation].join(':'),...(version?{$exception_release:'noscratch@'+version,app_version:version}:{}),product:'noscratch',code,surface,operation};
}
const Config=z.looseObject({posthogToken:z.unknown().optional()});
function readConfig(profile:string|undefined,configFile:string|undefined):string|null{
 for(const file of [profile&&path.join(profile,'observability.json'),configFile]){
  if(!file)continue;
  try {const s=fs.lstatSync(file);if(s.isSymbolicLink()||s.size>4096)continue;const value=Config.parse(JSON.parse(fs.readFileSync(file,'utf8')));if(typeof value.posthogToken==='string'&&value.posthogToken)return value.posthogToken;}catch{ /* optional config is never a startup dependency */ }
 }
 return null;
}
export type PosthogRequest={method:'POST';redirect:'error';headers:{'Content-Type':'application/json'};body:string;signal:AbortSignal};
// The subset of fetch this boundary uses.
export type PosthogFetch=(url:string,init:PosthogRequest)=>Promise<{ok:boolean}>;
export type ReportMeta={surface?:unknown;operation?:unknown};
export type Observability={status():{configured:boolean};report(error:unknown,meta?:ReportMeta):boolean;flush():Promise<boolean>};
export type ObservabilityOptions={offline?:boolean;profile?:string;configFile?:string;token?:string|null;release?:string;fetchImpl?:PosthogFetch;now?:()=>number;flushTimeoutMs?:number};
const codeOf=(error:unknown):unknown=>typeof error==='object'&&error!==null&&'code' in error?error.code:undefined;
export function createObservability({offline=offlineMode(),profile,configFile,token=offline?null:process.env.NOSCRATCH_POSTHOG_TOKEN||readConfig(profile,configFile),release='0.0.0',fetchImpl=(url,init)=>fetch(url,init),now=Date.now,flushTimeoutMs=1500}:ObservabilityOptions={}):Observability{
 // An empty or malformed project token disables reporting entirely.
 const key=!offline&&typeof token==='string'&&TOKEN.test(token)?token:null;
 const seen=new Map<string,number>(),pending=new Set<Promise<boolean>>();let windowStart=now(),sent=0;
 return {status:()=>({configured:!!key}),report(error,meta={}){
  if(!key)return false;
  const raw=codeOf(error);
  const code=typeof raw==='string'&&codes.has(raw)?raw:'INTERNAL_ERROR',surface=typeof meta.surface==='string'&&surfaces.has(meta.surface)?meta.surface:'runtime',operation=typeof meta.operation==='string'&&operations.has(meta.operation)?meta.operation:'unknown';
  const id=[code,surface,operation].join(':'),time=now();if(time-windowStart>=3600000){sent=0;windowStart=time;}const last=seen.get(id);if(sent>=50||(last!==undefined&&time-last<60000))return false;
  seen.set(id,time);while(seen.size>128){const oldest=seen.keys().next();if(oldest.done)break;seen.delete(oldest.value);}sent++;
  try {
   const properties=sanitizeEvent({release:'noscratch@'+release,tags:{code,surface,operation}});if(!properties)return false;
   const task=fetchImpl(POSTHOG_CAPTURE_URL,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},body:JSON.stringify({api_key:key,event:'$exception',timestamp:new Date(time).toISOString(),properties}),signal:AbortSignal.timeout(4000)}).then(r=>r.ok===true).catch(()=>false);
   pending.add(task);void task.finally(()=>pending.delete(task));return true;
  }catch{return false;}
 },async flush(){
  if(!key)return false;
  let timer:ReturnType<typeof setTimeout>|undefined;
  try {return await Promise.race([Promise.all([...pending]).then(results=>results.every(Boolean)),new Promise<boolean>(resolve=>{timer=setTimeout(()=>resolve(false),flushTimeoutMs);})]);}finally{clearTimeout(timer);}
 }};
}
export type FatalTarget={on(event:'uncaughtException'|'unhandledRejection',listener:(error:unknown)=>void):unknown;removeListener(event:'uncaughtException'|'unhandledRejection',listener:(error:unknown)=>void):unknown};
export function installFatalHandlers({telemetry,target=process,exit=(code:number)=>process.exit(code),timeoutMs=2000}:{telemetry:Observability;target?:FatalTarget;exit?:(code:number)=>void;timeoutMs?:number}):()=>void{
 if(!telemetry.status().configured)return ()=>{};
 let failing=false,exited=false;
 const terminate=()=>{if(!exited){exited=true;exit(1);}};
 const fail=(error:unknown)=>{
  if(failing)return;failing=true;
  telemetry.report(error,{surface:'native',operation:'unknown'});
  const timer=setTimeout(terminate,timeoutMs);
  void Promise.resolve().then(()=>telemetry.flush()).catch(()=>{}).finally(()=>{clearTimeout(timer);terminate();});
 };
 target.on('uncaughtException',fail);target.on('unhandledRejection',fail);
 return ()=>{target.removeListener('uncaughtException',fail);target.removeListener('unhandledRejection',fail);};
}
