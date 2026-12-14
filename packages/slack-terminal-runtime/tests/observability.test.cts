import {test} from 'node:test';import assert from 'node:assert/strict';import {EventEmitter} from 'node:events';import * as fs from 'node:fs';import * as os from 'node:os';import * as path from 'node:path';import {z} from 'zod';
import {createObservability,offlineMode,OFFLINE_HOST_RESOLVER_RULES,sanitizeEvent,installFatalHandlers,POSTHOG_CAPTURE_URL,type PosthogFetch,type PosthogRequest,type ReportMeta} from '../src/observability.cjs';
import {createNativeHost} from '../src/native-host.cjs';
const Body=z.strictObject({api_key:z.string(),event:z.literal('$exception'),timestamp:z.string(),properties:z.strictObject({distinct_id:z.string(),$process_person_profile:z.literal(false),$geoip_disable:z.literal(true),$exception_list:z.tuple([z.strictObject({type:z.literal('NoscratchError'),value:z.string(),mechanism:z.strictObject({handled:z.literal(true),synthetic:z.literal(true)})})]),$exception_fingerprint:z.string(),$exception_release:z.string().optional(),app_version:z.string().optional(),product:z.literal('noscratch'),code:z.string(),surface:z.string(),operation:z.string()})});
type Call={url:string;init:PosthogRequest};
function recorder(response:()=>Promise<{ok:boolean}>=async()=>({ok:true})){const calls:Call[]=[];const fetchImpl:PosthogFetch=(url,init)=>{calls.push({url,init});return response();};return {calls,fetchImpl};}
const body=(call:Call)=>Body.parse(JSON.parse(call.init.body));
test('empty, invalid or Sentry-only configuration stays disabled and never fetches',async()=>{
 const {calls,fetchImpl}=recorder();
 for(const token of [null,'','https://public@o1.ingest.us.sentry.io/123','phc_bad token','sk_live_1']){const o=createObservability({token,fetchImpl});assert.equal(o.status().configured,false);assert.equal(o.report(Error('private body')),false);assert.equal(await o.flush(),false);}
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'noscratch-obs-'));const file=path.join(dir,'observability.json');
 fs.writeFileSync(file,JSON.stringify({version:1,sentryDsn:'https://public@o1.ingest.us.sentry.io/123',posthogToken:null}));
 const saved=process.env.NOSCRATCH_POSTHOG_TOKEN;delete process.env.NOSCRATCH_POSTHOG_TOKEN;
 try {assert.equal(createObservability({configFile:file,fetchImpl}).status().configured,false);
  fs.writeFileSync(file,JSON.stringify({version:1,posthogToken:'phc_Test123'}));assert.equal(createObservability({configFile:file,fetchImpl}).status().configured,true);
  const profile=fs.mkdtempSync(path.join(os.tmpdir(),'noscratch-profile-'));fs.writeFileSync(path.join(profile,'observability.json'),JSON.stringify({posthogToken:'phc_Profile1'}));assert.equal(createObservability({profile,fetchImpl}).status().configured,true);
 } finally {if(saved!==undefined)process.env.NOSCRATCH_POSTHOG_TOKEN=saved;}
 assert.equal(calls.length,0);
});
test('offline mode disables reporting even with a valid token from any source and never fetches',async()=>{
 const {calls,fetchImpl}=recorder();
 assert.equal(offlineMode({NOSCRATCH_OFFLINE:'1'}),true);assert.equal(OFFLINE_HOST_RESOLVER_RULES,'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost');for(const value of [undefined,'','0','true'])assert.equal(offlineMode({NOSCRATCH_OFFLINE:value}),false);
 const explicit=createObservability({offline:true,token:'phc_Test123',fetchImpl});assert.equal(explicit.status().configured,false);assert.equal(explicit.report(Object.assign(Error('x'),{code:'INTERNAL_ERROR'})),false);assert.equal(await explicit.flush(),false);
 const profile=fs.mkdtempSync(path.join(os.tmpdir(),'noscratch-offline-'));fs.writeFileSync(path.join(profile,'observability.json'),JSON.stringify({posthogToken:'phc_Profile1'}));
 const saved={token:process.env.NOSCRATCH_POSTHOG_TOKEN,offline:process.env.NOSCRATCH_OFFLINE};process.env.NOSCRATCH_POSTHOG_TOKEN='phc_Env1';process.env.NOSCRATCH_OFFLINE='1';
 try {const fromEnv=createObservability({profile,configFile:path.resolve(__dirname,'../../../product-observability.json'),fetchImpl});assert.equal(fromEnv.status().configured,false);assert.equal(fromEnv.report(Error('x')),false);
  let exited=false;const target=new EventEmitter();installFatalHandlers({telemetry:fromEnv,target,exit:()=>{exited=true;}});assert.equal(target.listenerCount('uncaughtException'),0);assert.equal(exited,false);
 } finally {for(const [key,value] of [['NOSCRATCH_POSTHOG_TOKEN',saved.token],['NOSCRATCH_OFFLINE',saved.offline]] as const){if(value===undefined)delete process.env[key];else process.env[key]=value;}}
 assert.equal(calls.length,0);
});
test('committed product configuration enables the shared PostHog project',()=>{
 const saved=process.env.NOSCRATCH_POSTHOG_TOKEN;delete process.env.NOSCRATCH_POSTHOG_TOKEN;
 try {assert.equal(createObservability({configFile:path.resolve(__dirname,'../../../product-observability.json'),fetchImpl:recorder().fetchImpl}).status().configured,true);} finally {if(saved!==undefined)process.env.NOSCRATCH_POSTHOG_TOKEN=saved;}
});
test('only approved metadata reaches PostHog as an anonymous $exception and repeated errors are bounded',async()=>{
 let clock=0;const {calls,fetchImpl}=recorder();const o=createObservability({token:'phc_Test123',release:'0.5.8',fetchImpl,now:()=>clock});
 const error=Object.assign(Error('secret conversation /Users/private token=abcdef'),{code:'CAPTURE_UNAVAILABLE'});const metaWithBody={surface:'native',operation:'list',body:'PRIVATE'};
 assert.equal(o.report(error,metaWithBody),true);assert.equal(o.report(error,{surface:'native',operation:'list'}),false);clock=61000;assert.equal(o.report(error,{surface:'native',operation:'list'}),true);assert.equal(await o.flush(),true);
 assert.equal(calls.length,2);const [first,second]=calls;assert.equal(first.url,POSTHOG_CAPTURE_URL);assert.equal(POSTHOG_CAPTURE_URL,'https://us.i.posthog.com/i/v0/e/');
 assert.equal(first.init.method,'POST');assert.equal(first.init.redirect,'error');assert.deepEqual(first.init.headers,{'Content-Type':'application/json'});
 const sent=body(first);assert.equal(sent.api_key,'phc_Test123');assert.equal(sent.timestamp,new Date(0).toISOString());
 assert.deepEqual({...sent.properties,distinct_id:'x'},{distinct_id:'x',$process_person_profile:false,$geoip_disable:true,$exception_list:[{type:'NoscratchError',value:'Noscratch CAPTURE_UNAVAILABLE',mechanism:{handled:true,synthetic:true}}],$exception_fingerprint:'noscratch:CAPTURE_UNAVAILABLE:native:list',$exception_release:'noscratch@0.5.8',app_version:'0.5.8',product:'noscratch',code:'CAPTURE_UNAVAILABLE',surface:'native',operation:'list'});
 assert.match(sent.properties.distinct_id,/^[0-9a-f-]{36}$/);assert.notEqual(body(second).properties.distinct_id,sent.properties.distinct_id);
 assert(!first.init.body.match(/secret|PRIVATE|Users|abcdef|body/));
 assert.equal(sanitizeEvent({tags:{code:'TOKEN_SECRET',surface:'native',operation:'list'}}),null);
 const unknown=sanitizeEvent({release:'noscratch@1.2.3 /Users/x',tags:{code:'INTERNAL_ERROR',surface:'runtime',operation:'unknown'}});assert.equal(unknown?.$exception_release,undefined);assert.equal(unknown?.app_version,undefined);assert.equal(unknown?.product,'noscratch');
});
test('hourly cap limits distinct keys to 50 per process',async()=>{
 let clock=0;const {calls,fetchImpl}=recorder();const o=createObservability({token:'phc_Test123',fetchImpl,now:()=>clock});
 const codes=['DIAGNOSTIC_TEST','INTERNAL_ERROR','RENDERER_ERROR','UNHANDLED_REJECTION','PROCESS_ERROR','CONNECTION_PENDING','CONNECTION_LOST','CAPTURE_UNAVAILABLE','CAPTURE_TIMEOUT','AUTH_FAILED'],ops=['connect','list','attach','detach','control','release'];
 let accepted=0;for(const code of codes)for(const operation of ops)if(o.report({code},{surface:'native',operation}))accepted++;
 assert.equal(accepted,50);clock=3600000;assert.equal(o.report({code:'AUTH_FAILED'},{surface:'native',operation:'release'}),true);await o.flush();assert.equal(calls.length,51);
});
test('PostHog transport failure cannot break connection operations and flush is bounded',async()=>{
 const rejecting=createObservability({token:'phc_Test123',fetchImpl:()=>Promise.reject(Error('offline'))});assert.equal(rejecting.report({code:'CONNECTION_LOST'},{surface:'native',operation:'list'}),true);assert.equal(await rejecting.flush(),false);
 const throwing=createObservability({token:'phc_Test123',fetchImpl:()=>{throw Error('sync offline');}});assert.equal(throwing.report({code:'CONNECTION_LOST'},{surface:'native',operation:'list'}),false);
 const failing=createObservability({token:'phc_Test123',fetchImpl:async()=>({ok:false})});failing.report({code:'CONNECTION_LOST'},{surface:'native',operation:'list'});assert.equal(await failing.flush(),false);
 const odd=createObservability({token:'phc_Test123',fetchImpl:async()=>({get ok():boolean{throw Error('bad response');}})});odd.report({code:'CONNECTION_LOST'},{surface:'native',operation:'list'});assert.equal(await odd.flush(),false);
 const hanging=createObservability({token:'phc_Test123',fetchImpl:()=>new Promise(()=>{}),flushTimeoutMs:20});hanging.report({code:'CONNECTION_LOST'},{surface:'native',operation:'list'});const started=Date.now();assert.equal(await hanging.flush(),false);assert(Date.now()-started<1000);
});
test('extension diagnostic accepts only fixed codes and never starts runtime or receives body',async()=>{
 const reports:{e:unknown;m:ReportMeta|undefined}[]=[];
 const host=createNativeHost({profile:'/unused',ensureService:()=>assert.fail('diagnostic must not start runtime'),telemetry:{status:()=>({configured:true}),report:(e,m)=>{reports.push({e,m});return true;},flush:async()=>true}});
 assert.deepEqual(await host({type:'diagnostic',protocolVersion:2,code:'RENDERER_ERROR'}),{ok:true});assert.equal(reports[0].m?.surface,'extension');await assert.rejects(host({type:'diagnostic',protocolVersion:2,code:'RENDERER_ERROR',body:'PRIVATE'}));assert.equal(reports.length,1);
});
test('fatal handler waits for bounded sanitized telemetry flush then exits once',async()=>{
 const target=new EventEmitter(),calls:(string|number)[]=[];let finish:((value:boolean)=>void)|undefined;
 const remove=installFatalHandlers({target,telemetry:{status:()=>({configured:true}),report:()=>{calls.push('report');return true;},flush:()=>new Promise<boolean>(r=>finish=r)},exit:code=>calls.push(code),timeoutMs:100});target.emit('uncaughtException',Error('PRIVATE'));assert.deepEqual(calls,['report']);await Promise.resolve();assert.ok(finish);finish(true);await new Promise(r=>setImmediate(r));assert.deepEqual(calls,['report',1]);remove();assert.equal(target.listenerCount('unhandledRejection'),0);
});
