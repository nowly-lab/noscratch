import { z } from 'zod';
import { openXComposer, type ComposerTabs } from './x-composer.js';
const request = z.strictObject({ id: z.string().uuid(), type: z.literal('execute'), provider: z.enum(['slack','chatwork','gmail','x','teams']), tool: z.string(), tabId: z.number().int().positive(), arguments: z.record(z.string(),z.json()), expiresAt:z.number().int().positive().optional() });
const providerFor = (value: string) => {
  const url = new URL(value);
  if(url.origin==='https://app.slack.com' && url.pathname.startsWith('/client/')) return 'slack';
  if(['https://www.chatwork.com','https://chatwork.com'].includes(url.origin)) return 'chatwork';
  if(url.origin==='https://mail.google.com' && url.pathname.startsWith('/mail/')) return 'gmail';
  if(url.origin==='https://x.com') return 'x';
  if(url.origin==='https://teams.live.com') return 'teams';
  return null;
};
const allowed = new Set(['slack__inspect_context','slack__read_thread','slack__send_message','slack__files_ready','slack__send_files','chatwork__inspect_context','chatwork__read_messages','chatwork__send_message','gmail__inspect_context','gmail__read_messages','gmail__send_message','x__inspect_context','x__read_posts','x__open_composer','teams__inspect_context','teams__read_messages','teams__send_message']);
const failureCodes = new Set(['TARGET_MISMATCH','CAPABILITY_UNAVAILABLE','PROVIDER_READ_FAILED','OUTCOME_UNKNOWN','UPLOAD_FAILED']);
// Structural views of chrome.scripting/chrome.tabs: the real APIs satisfy them and tests can supply doubles.
export type InjectionReply={frameId:number;documentId?:string;result?:unknown};
export type ExecutionScripting={executeScript<Args extends unknown[],Result>(injection:chrome.scripting.ScriptInjection<Args,Result>):Promise<InjectionReply[]>};
export type ExecutionTabs={get(tabId:number):Promise<{url?:string;index?:number;windowId?:number}>}&Pick<ComposerTabs,'create'>;
export async function captureExecutionTarget(raw:object,scripting:ExecutionScripting=chrome.scripting,tabs:ExecutionTabs=chrome.tabs){
  const input=request.parse(raw),tab=await tabs.get(input.tabId);
  if(!tab.url||providerFor(tab.url)!==input.provider)throw Error('TARGET_MISMATCH');
  const frames=await scripting.executeScript({target:{tabId:input.tabId,frameIds:[0]},func:()=>location.href});
  const frame=frames.find(value=>value.frameId===0);
  if(!frame?.documentId||frame.result!==tab.url||(await tabs.get(input.tabId)).url!==tab.url)throw Error('TARGET_MISMATCH');
  return {url:tab.url,documentId:frame.documentId};
}
export async function executeRequest(raw: object, scripting: ExecutionScripting = chrome.scripting, tabs: ExecutionTabs = chrome.tabs, check=()=>{}, target?:{url:string;documentId:string}) {
  const input = request.parse(raw);
  if (!allowed.has(input.tool) || !input.tool.startsWith(input.provider+'__')) throw Error('CAPABILITY_UNAVAILABLE');
  const before = await tabs.get(input.tabId);
  if(!before.url || providerFor(before.url)!==input.provider || (target && before.url!==target.url)) throw Error('TARGET_MISMATCH');
  check();
  const injection = await scripting.executeScript({target:target?{tabId:input.tabId,documentIds:[target.documentId]}:{tabId:input.tabId,frameIds:[0]},world:'MAIN',files:['adapters/providers.js']});
  const documentId=injection.find(result=>result.frameId===0)?.documentId;
  if(!documentId || (target && documentId!==target.documentId) || (await tabs.get(input.tabId)).url!==before.url) throw Error('TARGET_MISMATCH');
  // Target Chrome's exact document, including same-URL reloads. A navigation
  // after injection cannot execute a mutation in the replacement document.
  check();
  // Allowed URL changes after the tool returned: X's quote dialog is an in-page
  // route, and Gmail may change only the hash after sending (Send & Archive).
  const sent=new URL(before.url);
  const after=input.tool==='x__open_composer'?'https://x.com/compose/post':input.tool==='gmail__send_message'?sent.origin+sent.pathname:'';
  const result=await scripting.executeScript({target:{tabId:input.tabId,documentIds:[documentId]},world:'MAIN',func:async (tool:string,args: { [key:string]:z.infer<ReturnType<typeof z.json>> }, href:string, allowed:string, expiresAt:number)=>{
    if(location.href!==href) return {error:'TARGET_MISMATCH'};
    try {
      const registry = Reflect.get(globalThis,'SlackTerminalProviders') as {execute(input:{tool:string;arguments:object;expiresAt?:number}):Promise<z.infer<ReturnType<typeof z.json>>>};
      const value=await registry.execute(expiresAt?{tool,arguments:args,expiresAt}:{tool,arguments:args});
      if(location.href!==href&&!(allowed&&location.origin+location.pathname===allowed)) return {error:'TARGET_MISMATCH'};
      return {result:value};
    } catch(error) { return {error:error instanceof Error ? error.message : 'PROVIDER_READ_FAILED'}; }
  },args:[input.tool,input.arguments,before.url,after,input.expiresAt??0]});
  const reply=result.find(value=>value.frameId===0 && value.documentId===documentId);
  if(!reply) throw Error('TARGET_MISMATCH');
  const response=z.object({result:z.json().optional(),error:z.string().optional()}).parse(reply.result);
  if(response.error) throw Error(failureCodes.has(response.error)?response.error:'PROVIDER_READ_FAILED');
  if(input.tool==='x__open_composer') return {id:input.id,result:await openXComposer(response.result??null,input.arguments,input.tabId,tabs)};
  return {id:input.id,result:response.result??null};
}
