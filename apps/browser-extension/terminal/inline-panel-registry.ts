import {z} from 'zod';
import {ReplyContext} from '@slack-terminal/runtime/reply-contracts';
import {KnowledgeStart} from '@slack-terminal/runtime/knowledge-contracts';
import {Session as SessionSchema} from '@slack-terminal/runtime/contracts';
import type {Session,TerminalEvent} from '@slack-terminal/runtime/types';
import type {TerminalBootstrap,TerminalConnection} from './terminal-connection.js';
import type {BootstrapValue} from './bridge.js';
import {focusReplyTab,reopenReplyConversation,isReopenableUrl,type ReplyTabs,type ReplyWindows} from './reply-tabs.js';
export type InlineSender={id?:string;url?:string;frameId?:number;documentId?:string;tab?:{id?:number;url?:string;title?:string}};
export type InlineOwner={tabId:number;documentId:string};
const Target=z.strictObject({provider:z.enum(['slack','chatwork','gmail','x','teams']),workspaceId:z.string().min(1).max(128),channelId:z.string().min(1).max(128),threadTs:z.string().min(1).max(128),messageTs:z.string().min(1).max(128)});
// purpose 'knowledge': an LLM started from the message's bookmark; a reply and a knowledge LLM of one message are separate records.
const StoredRecord=Target.extend({purpose:z.literal('knowledge').optional(),key:z.string().min(1).max(1000),tabId:z.number().int().positive(),appId:z.string().min(1).max(128),sessionId:z.string().min(1).max(128),generation:z.string().min(1).max(128),updatedAt:z.number().int().nonnegative(),url:z.string().max(2048).optional(),label:z.string().max(200).optional()});
const Store=z.strictObject({version:z.literal(1),records:z.array(StoredRecord).max(128)});
type SavedState=z.infer<typeof Store>;type RecordValue=z.infer<typeof StoredRecord>;type TargetValue=z.infer<typeof Target>;
const Message=z.discriminatedUnion('type',[
 z.strictObject({type:z.literal('inline:list')}),
 z.strictObject({type:z.literal('inline:open'),panelId:z.string().uuid(),requestId:z.string().uuid(),issuedAt:z.number().int().nonnegative(),captureId:z.string().min(1),context:ReplyContext,knowledge:z.strictObject({excerpt:KnowledgeStart.shape.excerpt}).optional(),explore:z.literal(true).optional()}),
 z.strictObject({type:z.literal('inline:reveal'),key:z.string().min(1).max(1000)}),
 z.strictObject({type:z.literal('inline:end'),key:z.string().min(1).max(1000)}),
]);
export type InlineDescriptor=TargetValue&{key:string;sessionId:string;generation:string;purpose?:'knowledge'};
// The page shows a status chip only; it never receives a terminal or a credential.
export type InlineReply={status:'ready';key:string;panelId:string;sessionId:string;generation:string}|{status:'revealed'}|{status:'upgrade-required'}|{status:'ended'}|{status:'closed'};
type Dependencies={
 extensionId:string;
 bootstrap:()=>Promise<BootstrapValue>;
 connect:(bootstrap:TerminalBootstrap)=>Promise<TerminalConnection>;
 resume:(bootstrap:BootstrapValue,command:{op:'reply-resume';instanceId:string;tabId:number;sessionId:string;generation:string})=>Promise<Session|null>;
 read:()=>Promise<object>;write:(state:SavedState)=>Promise<void>;
 notifyParent:(owner:InlineOwner,message:{type:'inline:session-status';key:string;sessionId:string;generation:string;state:'running'|'exited'|'stopped'})=>Promise<void>;
 now:()=>number;
 // Side panel: return to or reopen the tab a reply was started from.
 popupUrl?:string;tabs?:ReplyTabs;windows?:ReplyWindows;refreshTab?:(tabId:number)=>Promise<void>;
 rebind?:(bootstrap:BootstrapValue,command:{op:'reply-rebind';instanceId:string;sessionId:string;generation:string;fromTabId:number;toTabId:number})=>Promise<Session|null>;
};
const RepliesMessage=z.discriminatedUnion('type',[z.strictObject({type:z.literal('replies:list')}),z.strictObject({type:z.literal('replies:focus'),key:z.string().min(1).max(1000)}),z.strictObject({type:z.literal('replies:reopen'),key:z.string().min(1).max(1000)})]);
export type ReplyRow={key:string;provider:string;label:string;tab:'open'|'closed';canReopen:boolean;pending?:boolean;unconfirmed?:boolean;problem?:string};
const REBIND_RUNTIME=[0,5,24],KNOWLEDGE_RUNTIME=[0,6,12],EXPLORE_RUNTIME=[0,6,15];
const atLeast=(version:string|undefined,min:number[])=>{const v=version?.split('.').map(Number);if(!v||v.length!==3||v.some(n=>!Number.isSafeInteger(n)))return false;for(let i=0;i<3;i++){if(v[i]!==min[i])return v[i]>min[i];}return true;};
const ADOPTION_MS=120000,RETRY_MS=2000,RECONCILE_MS=2000;
// A reopened page may still be loading; these mean "not shown yet", not "different conversation".
const TRANSIENT=new Set(['TARGET_MISMATCH','NOT_READY','TIMEOUT','DISCONNECTED']);
function fail(code:string):never{throw Error(code);}
const eventTarget=(event:TerminalEvent)=>event.type==='session'?{id:event.session.id,generation:event.session.generation}:{id:event.sessionId,generation:event.generation};
type Purpose='knowledge'|undefined;
// A reply keeps the key it always had; a knowledge LLM of the same message adds its purpose.
const keyFor=(tabId:number,target:TargetValue,purpose?:Purpose)=>JSON.stringify([tabId,target.provider,target.workspaceId,target.channelId,target.threadTs,target.messageTs,...(purpose?[purpose]:[])]);
// X's and Gmail's accounts are not in their URLs; the capture probe binds the account instead.
function source(sender:InlineSender):{provider:'slack'|'chatwork'|'gmail'|'x'|'teams';workspaceId?:string}|null{
 try{const documentUrl=new URL(sender.url||''),url=new URL(sender.tab?.url||sender.url||'');
  if(url.origin!==documentUrl.origin)return null;
  if(url.origin==='https://app.slack.com'&&url.pathname.startsWith('/client/'))return {provider:'slack',workspaceId:url.pathname.split('/')[2]||''};
  if(['https://www.chatwork.com','https://chatwork.com'].includes(url.origin)){const room=url.hash.match(/^#!rid(\d+)(?:-|$)/)?.[1];if(room)return {provider:'chatwork',workspaceId:'CW'+room};}
  if(url.origin==='https://x.com')return {provider:'x'};
  // Teams' chat and account are not in its URL either; the capture probe binds them.
  if(url.origin==='https://teams.live.com')return {provider:'teams'};
  if(url.origin==='https://mail.google.com'&&url.pathname.startsWith('/mail/'))return {provider:'gmail'};
 }catch{}return null;
}
export function createInlineRegistry(deps:Dependencies){
 let records=new Map<string,RecordValue>(),loading:Promise<void>|undefined,storageQueue=Promise.resolve();
 const starts=new Map<string,Promise<{record:RecordValue;session:Session}>>();
 let historyFull=false;
 const adoptions=new Map<string,{toTabId:number;expiresAt:number;lastTry:number;lastCode?:string}>(),problems=new Map<string,string>(),reopening=new Set<string>();
 let reconciledAt=-Infinity,confirmed=false;
 const ended=new Set<string>(),watchers=new Map<string,Map<string,InlineOwner>>();
 const identity=(appId:string,id:string,generation:string)=>JSON.stringify([appId,id,generation]);
 const dead=(record:RecordValue)=>historyFull||ended.has(identity(record.appId,record.sessionId,record.generation));
 const watch=(record:RecordValue,owner:InlineOwner)=>{let owners=watchers.get(record.key);if(!owners){owners=new Map();watchers.set(record.key,owners);}owners.set(owner.documentId,owner);while(owners.size>4)owners.delete(owners.keys().next().value!);};
 let connected:Promise<{connection:TerminalConnection;bootstrap:BootstrapValue}>|undefined;
 const load=()=>loading??=(async()=>{const saved=Store.parse(await deps.read());records=new Map(saved.records.filter(r=>r.key===keyFor(r.tabId,r,r.purpose)).map(r=>[r.key,r]));})();
 const persist=(change:(draft:Map<string,RecordValue>)=>void)=>{
  const task=storageQueue.then(async()=>{await load();const draft=new Map(records);change(draft);const retained=[...draft.values()].sort((a,b)=>b.updatedAt-a.updatedAt).slice(0,128);await deps.write({version:1,records:retained});records=new Map(retained.map(r=>[r.key,r]));});
  storageQueue=task.catch(()=>{});return task;
 };
 const publish=(event:TerminalEvent,appId:string)=>{
  const target=eventTarget(event),terminal=event.type==='removed'||event.type==='session'&&event.session.state!=='running';
  if(terminal){if(ended.size>=4096)historyFull=true;else ended.add(identity(appId,target.id,target.generation));}
  if(event.type==='removed'||event.type==='session'){
   for(const record of records.values())if(record.appId===appId&&record.sessionId===target.id&&record.generation===target.generation){
    const state=event.type==='removed'?'stopped':event.session.state;
    for(const owner of watchers.get(record.key)?.values()||[])void deps.notifyParent(owner,{type:'inline:session-status',key:record.key,sessionId:record.sessionId,generation:record.generation,state}).catch(()=>{});
   }
   if(terminal)void persist(draft=>{for(const [key,record] of draft)if(dead(record)){draft.delete(key);watchers.delete(key);}}).catch(()=>{});
  }
 };
 const connection=async()=>{
  if(connected){const current=await connected;if(!current.connection.closed)return current;connected=undefined;}
  connected=(async()=>{
   const bootstrap=await deps.bootstrap();const version=bootstrap.runtimeVersion?.split('.').map(Number);
   if(!version||version.length!==3||version.some(n=>!Number.isSafeInteger(n))||version[0]===0&&(version[1]<5||version[1]===5&&version[2]<6))fail('UPGRADE_REQUIRED');
   const client=await deps.connect(bootstrap);client.subscribe(event=>publish(event,client.identity.appId));
   return {connection:client,bootstrap};
  })();
  try{return await connected;}catch(error){connected=undefined;throw error;}
 };
 const resume=async(record:RecordValue)=>{
  const c=await connection();if(dead(record)||record.appId!==c.connection.identity.appId)return null;
  return deps.resume(c.bootstrap,{op:'reply-resume',instanceId:record.appId,tabId:record.tabId,sessionId:record.sessionId,generation:record.generation});
 };
 const own=(sender:InlineSender):InlineOwner|null=>sender.id===deps.extensionId&&sender.frameId===0&&sender.tab?.id&&sender.documentId&&source(sender)?{tabId:sender.tab.id,documentId:sender.documentId}:null;
 const ready=(owner:InlineOwner,panelId:string,record:RecordValue,session:Session):InlineReply=>{
  if(dead(record)||session.state!=='running')fail('SESSION_EXPIRED');watch(record,owner);
  return {status:'ready',key:record.key,panelId,sessionId:session.id,generation:session.generation};
 };
 // Query presence only. This never launches/replays a reply or probes message content.
 const reconcileLive=async(force=false)=>{
  if(!force&&deps.now()-reconciledAt<RECONCILE_MS)return confirmed;
  reconciledAt=deps.now();
  // Only records that existed, unchanged, before the list request may be removed by its snapshot;
  // a reply started or replaced meanwhile is newer than the snapshot.
  const eligible=new Map([...records].map(([key,record])=>[key,record.sessionId+'\u0000'+record.generation]));
  try{
   const c=await connection(),response=await c.connection.request({op:'list',appId:c.connection.identity.appId});
   if(!response.ok){confirmed=false;return confirmed;}
   const snapshot=z.object({appId:z.string(),sessions:z.array(SessionSchema)}).parse(response.value);
   if(snapshot.appId!==c.connection.identity.appId)fail('STALE_APP');
   await persist(draft=>{for(const [key,record]of draft)if(dead(record)||eligible.get(key)===record.sessionId+'\u0000'+record.generation&&(record.appId!==snapshot.appId||!snapshot.sessions.some(s=>s.id===record.sessionId&&s.generation===record.generation&&s.state==='running'))){draft.delete(key);watchers.delete(key);adoptions.delete(key);}});
   confirmed=true;
  }catch{confirmed=false;/* Offline metadata remains explicitly unconfirmed until authenticated restore. */}
  return confirmed;
 };
 // Move a reply to its reopened tab once that tab shows the same target. Loading pages retry until expiry.
 const adopt=async(key:string,pending:{toTabId:number;expiresAt:number;lastTry:number;lastCode?:string},notify:boolean)=>{
  const record=records.get(key);if(!record||!deps.rebind){adoptions.delete(key);return;}
  pending.lastTry=deps.now();
  try{
   const c=await connection(),session=await deps.rebind(c.bootstrap,{op:'reply-rebind',instanceId:record.appId,sessionId:record.sessionId,generation:record.generation,fromTabId:record.tabId,toTabId:pending.toTabId});
   if(!session){adoptions.delete(key);problems.set(key,'SESSION_EXPIRED');return;}
   const moved:RecordValue={...record,tabId:pending.toTabId,key:keyFor(pending.toTabId,record,record.purpose),updatedAt:deps.now()};
   adoptions.delete(key);problems.delete(key);
   await persist(draft=>{draft.delete(key);draft.set(moved.key,moved);});watchers.delete(key);
   if(notify)await deps.refreshTab?.(pending.toTabId).catch(()=>{});
  }catch(error){
   const code=error instanceof Error&&/^[A-Z_]{2,64}$/.test(error.message)?error.message:'REBIND_FAILED';
   if(TRANSIENT.has(code))pending.lastCode=code;else{adoptions.delete(key);problems.set(key,code);}
  }
 };
 const expireAdoptions=()=>{for(const [key,pending]of adoptions)if(pending.expiresAt<deps.now()){adoptions.delete(key);problems.set(key,pending.lastCode??'TARGET_MISMATCH');}};
 return {
  isBusy(){return starts.size>0||[...records.values()].some(record=>!dead(record));},
  invalidateTab(tabId:number){for(const owners of watchers.values())for(const [id,owner]of owners)if(owner.tabId===tabId)owners.delete(id);},
  async handle(raw:object,sender:InlineSender):Promise<InlineReply|InlineDescriptor[]|undefined>{
   const owner=own(sender);if(!owner)return;
   const message=Message.parse(raw);await load();await storageQueue;const page=source(sender)!;
   if(message.type==='inline:list'&&records.size)await reconcileLive(true);
   if(message.type==='inline:list')for(const [key,pending]of [...adoptions]){
    if(pending.toTabId!==owner.tabId||pending.expiresAt<deps.now())continue;
    const record=records.get(key);
    // A different service or workspace in the reopened tab is a definitive mismatch.
    if(!record||record.provider!==page.provider||(page.workspaceId!==undefined&&record.workspaceId!==page.workspaceId)){adoptions.delete(key);problems.set(key,'TARGET_MISMATCH');continue;}
    await adopt(key,pending,false);
   }
   if(message.type==='inline:list')return [...records.values()].filter(r=>r.tabId===owner.tabId&&r.provider===page.provider&&(page.workspaceId===undefined||r.workspaceId===page.workspaceId)).filter(r=>!dead(r)).map(r=>{watch(r,owner);const {key,provider,workspaceId,channelId,threadTs,messageTs,sessionId,generation,purpose}=r;return {key,provider,workspaceId,channelId,threadTs,messageTs,sessionId,generation,...(purpose?{purpose}:{})};});
   if(message.type==='inline:open'){
    // A bookmark's knowledge LLM and the explore reply are different starts; never both at once.
    if(message.knowledge&&message.explore)fail('INVALID_REQUEST');
    const context=message.context,target=Target.parse({provider:context.provider||'slack',workspaceId:context.workspaceId,channelId:context.channelId,threadTs:context.threadTs,messageTs:context.messageTs});
    if(target.provider!==page.provider||(page.workspaceId!==undefined&&target.workspaceId!==page.workspaceId))fail('TARGET_MISMATCH');
    const purpose:Purpose=message.knowledge?'knowledge':undefined,key=keyFor(owner.tabId,target,purpose);let starting=starts.get(key);const shared=!!starting;
    if(!starting){
     starting=(async()=>{
      const old=records.get(key);
      if(old){try{const existing=await resume(old);if(existing)return {record:old,session:existing};}catch(error){if(!(error instanceof Error)||error.message!=='TARGET_MISMATCH')throw error;}}
      const c=await connection(),pageUrl=sender.tab?.url||sender.url||"";
      const start={appId:c.connection.identity.appId,requestId:message.requestId,issuedAt:message.issuedAt,captureId:message.captureId,context:message.context};
      let result;
      if(message.knowledge){
       // The bookmark's source is the page it was pressed on; the runtime accepts only https URLs.
       if(!atLeast(c.bootstrap.runtimeVersion,KNOWLEDGE_RUNTIME))fail('UPGRADE_REQUIRED');
       result=await c.connection.request({op:'knowledge-start',...start,knowledge:{excerpt:message.knowledge.excerpt,sourceUrl:pageUrl,sourceTitle:(sender.tab?.title??'').slice(0,200)}});
      }else if(message.explore){
       // The magnifier: the message's reply, with the working folder's knowledge and code read first.
       if(!atLeast(c.bootstrap.runtimeVersion,EXPLORE_RUNTIME))fail('UPGRADE_REQUIRED');
       result=await c.connection.request({op:'reply-start',...start,explore:'knowledge'});
      }else result=await c.connection.request({op:'reply-start',...start});
      if(!result.ok)throw Error(result.code);
      const url=isReopenableUrl(pageUrl)?pageUrl:undefined,label=(purpose?'ナレッジ · ':'')+message.context.workspaceName;
      const session=SessionSchema.parse(result.value),record:RecordValue={...target,...(purpose?{purpose}:{}),key,tabId:owner.tabId,appId:c.connection.identity.appId,sessionId:session.id,generation:session.generation,updatedAt:deps.now(),...(url?{url}:{}),label:label.slice(0,200)};
      if(dead(record)||session.state!=='running')fail('SESSION_EXPIRED');
      await persist(draft=>{if(!dead(record))draft.set(key,record);});if(dead(record))fail('SESSION_EXPIRED');return {record,session};
     })();starts.set(key,starting);void starting.finally(()=>{if(starts.get(key)===starting)starts.delete(key);}).catch(()=>{});
    }
    const value=await starting;const session=shared?await resume(value.record):value.session;if(!session)fail('SESSION_EXPIRED');return ready(owner,message.panelId,value.record,session);
   }
   const record=records.get(message.key);
   if(!record||record.tabId!==owner.tabId||record.provider!==page.provider||record.workspaceId!==(page.workspaceId??record.workspaceId))return message.type==='inline:end'?{status:'closed'}:{status:'ended'};
   if(message.type==='inline:end'){
    const session=await resume(record);
    if(session){const c=await connection();const result=await c.connection.request({op:'stop',appId:record.appId,sessionId:session.id,generation:session.generation,requestId:crypto.randomUUID()});if(!result.ok)throw Error(result.code);}
    await persist(draft=>draft.delete(record.key));return {status:'closed'};
   }
   // 「アプリで開く」: probe the bound session, then ask the runtime to bring the Mac app forward.
   const session=await resume(record);
   if(!session){await persist(draft=>draft.delete(record.key));return {status:'ended'};}
   const c=await connection(),result=await c.connection.request({op:'reply-reveal',appId:record.appId,sessionId:session.id,generation:session.generation});
   // A runtime older than reply-reveal rejects the unknown command as INVALID_REQUEST.
   if(!result.ok)return result.code==='INVALID_REQUEST'||result.code==='UPGRADE_REQUIRED'?{status:'upgrade-required'}:fail(result.code);
   return {status:'revealed'};
  },
  async replies(raw:object,sender:InlineSender):Promise<{replies:ReplyRow[]}|{status:string}|undefined>{
   if(sender.id!==deps.extensionId||!deps.popupUrl||sender.url!==deps.popupUrl||sender.tab||!deps.tabs||!deps.windows)return;
   const message=RepliesMessage.parse(raw);await load();await storageQueue;const tabs=deps.tabs;
   const isOpen=async(tabId:number)=>{try{await tabs.get(tabId);return true;}catch{return false;}};
   if(message.type==='replies:list'){
    const live=await reconcileLive();
    for(const [key,pending]of [...adoptions])if(pending.expiresAt>=deps.now()&&deps.now()-pending.lastTry>=RETRY_MS&&await isOpen(pending.toTabId))await adopt(key,pending,true);
    expireAdoptions();
    const rows=[...records.values()].filter(record=>!dead(record));
    return {replies:await Promise.all(rows.map(async(record):Promise<ReplyRow>=>{const problem=problems.get(record.key),pending=adoptions.has(record.key);return {key:record.key,provider:record.provider,label:record.label??'',tab:await isOpen(record.tabId)?'open':'closed',canReopen:live&&!!record.url,...(pending?{pending}:{}),...(live?{}:{unconfirmed:true}),...(problem?{problem}:{})};}))};
   }
   expireAdoptions();
   const record=records.get(message.key);if(!record||dead(record))return {status:'ended'};
   if(message.type==='replies:focus')return {status:await focusReplyTab(record.tabId,tabs,deps.windows)};
   // One reopen per reply: a second click focuses the tab already opening.
   const pending=adoptions.get(record.key);
   if(pending){await focusReplyTab(pending.toTabId,tabs,deps.windows);return {status:'opening'};}
   if(reopening.has(record.key))return {status:'opening'};
   reopening.add(record.key);
   try{
    if(await isOpen(record.tabId))return {status:'not-closed'};
    if(!record.url)return {status:'no-url'};
    if(!atLeast((await deps.bootstrap()).runtimeVersion,REBIND_RUNTIME))return {status:'upgrade-required'};
    const toTabId=await reopenReplyConversation(record.url,tabs);
    problems.delete(record.key);adoptions.set(record.key,{toTabId,expiresAt:deps.now()+ADOPTION_MS,lastTry:deps.now()});
    return {status:'opening'};
   }finally{reopening.delete(record.key);}
  },
 };
}
