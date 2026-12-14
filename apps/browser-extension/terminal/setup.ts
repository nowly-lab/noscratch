import {z} from 'zod';
import {Provider,type ReplyProvider} from '@slack-terminal/runtime/reply-preferences';
import type {Response} from '@slack-terminal/runtime/types';
import {ReplyReadiness,setupInstruction,replySetupComplete} from './setup-state.js';
export type SetupSender={id?:string;url?:string;frameId?:number;tab?:{id?:number}};
export function trustedSetupUi(sender:SetupSender,extensionId:string,popupUrl:string,onboardingUrl:string){
 return sender.id===extensionId&&(!sender.frameId||sender.frameId===0)&&((sender.url===popupUrl&&!sender.tab)||Boolean(sender.tab?.id&&sender.url?.split(/[?#]/)[0]===onboardingUrl));
}
function providerFor(sender:SetupSender):ReplyProvider|null{
 try{const u=new URL(sender.url||'');if(!sender.tab?.id||sender.frameId!==0)return null;
 if(u.origin==='https://app.slack.com'&&u.pathname.startsWith('/client/'))return 'slack';
 if(['https://chatwork.com','https://www.chatwork.com'].includes(u.origin))return 'chatwork';
 if(u.origin==='https://mail.google.com'&&u.pathname.startsWith('/mail/'))return 'gmail';
 if(u.origin==='https://x.com')return 'x';
 if(u.origin==='https://teams.live.com')return 'teams';}catch{}
 return null;
}
export function createSetupCoordinator(deps:{extensionId:string;popupUrl:string;onboardingUrl:string;read:(provider:ReplyProvider)=>Promise<Response>;tabs:{query:()=>Promise<{id?:number;url?:string}[]>;create:(url:string)=>Promise<void>;update:(id:number,url?:string)=>Promise<void>}}){
 let queue=Promise.resolve();
 const open=(provider:ReplyProvider)=>{
  const task=queue.then(async()=>{const url=deps.onboardingUrl+'?provider='+provider;
   const existing=(await deps.tabs.query()).find(t=>t.id&&t.url?.split(/[?#]/)[0]===deps.onboardingUrl);
   if(existing?.id)await deps.tabs.update(existing.id,existing.url===url?undefined:url);else await deps.tabs.create(url);
  });queue=task.catch(()=>{});return task;
 };
 return {open,async installed(details:{reason:string}){if(details.reason==='install')await open('slack');},async handle(raw:object,sender:SetupSender){
  if(sender.id!==deps.extensionId)return;
  const message=z.discriminatedUnion('type',[z.strictObject({type:z.literal('setup:reply')}),z.strictObject({type:z.literal('setup:open'),provider:Provider})]).parse(raw);
  if(message.type==='setup:open'){if(!trustedSetupUi(sender,deps.extensionId,deps.popupUrl,deps.onboardingUrl))return;await open(message.provider);return {status:'opened'};}
  const provider=providerFor(sender);if(!provider)return;
  let code='APP_REQUIRED';
  try{const response=await deps.read(provider);if(!response.ok){code=response.code==='INVALID_REQUEST'?'UPGRADE_REQUIRED':response.code;}else{
   const value=ReplyReadiness.parse(response.value);if(value.provider!==provider)throw Error('TARGET_MISMATCH');
   if(replySetupComplete(value.preferences)&&value.engine.state==='ready')return {status:'ready'};
   code=value.engine.state!=='ready'?value.engine.code||'LLM_UPDATE_REQUIRED':'SETUP_REQUIRED';
  }}catch(error){const raw=error instanceof Error?error.message:'';code=['AUTH_FAILED','UPGRADE_REQUIRED','UPDATE_PENDING','UPDATE_PREPARING','EXTENSION_NOT_ALLOWED'].includes(raw)?raw:'APP_REQUIRED';}
  await open(provider);return {status:'setup-required',code,error:setupInstruction(code)};
 }};
}
