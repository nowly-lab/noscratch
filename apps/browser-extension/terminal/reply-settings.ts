import {z} from 'zod';
import {Provider,Preferences,type ReplyProvider,type ReplyPreferences} from '@slack-terminal/runtime/reply-preferences';
import {ReplyReadiness} from './setup-state.js';
import type {Response} from '@slack-terminal/runtime/types';
type Sender={id?:string;url?:string;frameId?:number;tab?:{id?:number}};
export function createReplySettings(deps:{extensionId:string;popupUrl:string;onboardingUrl?:string;request:(command:{op:'reply-preferences'|'reply-readiness';provider:ReplyProvider;llm?:'claude'|'codex';preferences?:ReplyPreferences})=>Promise<Response>}){
 const Message=z.discriminatedUnion('type',[z.strictObject({type:z.literal('onboarding:readiness'),provider:Provider,llm:z.enum(['claude','codex']).optional()}),z.strictObject({type:z.literal('onboarding:read'),provider:Provider}),z.strictObject({type:z.literal('onboarding:save'),provider:Provider,preferences:Preferences})]);
 return async(raw:object,sender:Sender)=>{
  const panel=sender.url===deps.popupUrl&&!sender.tab;
  const setup=Boolean(deps.onboardingUrl&&sender.tab?.id&&sender.url?.split(/[?#]/)[0]===deps.onboardingUrl);
  if(sender.id!==deps.extensionId||sender.frameId!==undefined&&sender.frameId!==0||!panel&&!setup)return;
  const message=Message.parse(raw),result=await deps.request({op:message.type==='onboarding:readiness'?'reply-readiness':'reply-preferences',provider:message.provider,...(message.type==='onboarding:readiness'&&message.llm?{llm:message.llm}:{}),...(message.type==='onboarding:save'?{preferences:message.preferences}:{})});
  if(!result.ok)throw Error(result.code==='INVALID_REQUEST'?'UPGRADE_REQUIRED':message.type==='onboarding:readiness'?result.code:result.message);
  if(message.type==='onboarding:readiness')return ReplyReadiness.parse(result.value);
  return z.strictObject({provider:Provider,preferences:Preferences}).parse(result.value);
 };
}
