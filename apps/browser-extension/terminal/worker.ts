import {createSetupCoordinator} from './setup.js';
import {createReplySettings} from './reply-settings.js';
import {terminalConnectionFailure} from './connection-errors.js';
import {configureSidePanel} from './side-panel.js';
import {createExtensionUpdater,createWorkGate,ReceiptIds} from './update.js';
import { productBridge, requestCapture, TERMINAL_MESSAGE_TYPES } from './bridge.js';
import {createInlineRegistry} from './inline-panel-registry.js';
import {connectTerminal} from './terminal-connection.js';
import {Session as SessionSchema} from '@slack-terminal/runtime/contracts';
import {z} from 'zod';
import {createPermissions} from './permissions.js';
import { executeRequest, captureExecutionTarget } from './execute.js';
import {createCatalogStatus} from './catalog.js';
import {focusTabResult} from './reply-tabs.js';
import {createKnowledgeCapture,knowledgeScripting,registerKnowledgeMenu} from './knowledge-capture.js';
const gate=createWorkGate();
let starting: Promise<void> | undefined;
async function ensureOffscreen() {
  if(starting) return starting;
  starting=(async()=>{
    const contexts=await chrome.runtime.getContexts({contextTypes:[chrome.runtime.ContextType.OFFSCREEN_DOCUMENT]});
    if(!contexts.length) await chrome.offscreen.createDocument({url:'offscreen/offscreen.html',reasons:[chrome.offscreen.Reason.WORKERS],justification:'Maintain the authenticated connection to the local terminal service'});
  })().finally(()=>{starting=undefined;});
  return starting;
}
const updater=createExtensionUpdater({
  extensionId:chrome.runtime.id,popupUrl:chrome.runtime.getURL('popup.html'),installedVersion:chrome.runtime.getManifest().version,
  storeManaged:async()=>{try{return (await chrome.management.getSelf()).installType==='normal'&&Boolean(chrome.runtime.getManifest().update_url);}catch{return false;}},
  read:async()=>{await chrome.storage.local.setAccessLevel({accessLevel:'TRUSTED_CONTEXTS'});const saved=await chrome.storage.local.get('slackTerminalUpdate');return saved.slackTerminalUpdate??{};},
  write:async value=>{await chrome.storage.local.set({slackTerminalUpdate:value});},
  check:()=>chrome.runtime.requestUpdateCheck(),now:Date.now,reload:()=>chrome.runtime.reload(),
  prepare:async()=>{
    const idle=gate.prepare();
    // The receipt survives its offscreen owner. No document is not proof of idle.
    if(ReceiptIds.parse((await chrome.storage.local.get('slackTerminalUncertainMutations')).slackTerminalUncertainMutations??[]).length)return false;
    const contexts=await chrome.runtime.getContexts({contextTypes:[chrome.runtime.ContextType.OFFSCREEN_DOCUMENT]});
    if(!contexts.length)return idle;
    const result=await chrome.runtime.sendMessage({type:'update:prepare-offscreen'});
    return idle&&result?.safe===true;
  },
  resume:async()=>{gate.resume();await chrome.runtime.sendMessage({type:'update:resume-offscreen'}).catch(()=>{});},
  unresolved:async()=>ReceiptIds.parse((await chrome.storage.local.get('slackTerminalUncertainMutations')).slackTerminalUncertainMutations??[]).length,
  acknowledgeVerified:async()=>{await ensureOffscreen();const result=await chrome.runtime.sendMessage({type:'update:acknowledge-offscreen'});return result?.ok===true;},
  panelsSafe:async()=>{
    const contexts=await chrome.runtime.getContexts({});
    return contexts.every(context=>context.documentUrl===chrome.runtime.getURL('popup.html')||context.documentUrl===chrome.runtime.getURL('offscreen/offscreen.html')||context.contextType===chrome.runtime.ContextType.BACKGROUND);
  },
});
chrome.runtime.onUpdateAvailable.addListener(details=>{void updater.available(details.version);});
const catalogStatus=createCatalogStatus({extensionId:chrome.runtime.id,popupUrl:chrome.runtime.getURL('popup.html'),bootstrap:()=>gate.run(()=>productBridge().bootstrap()),socketStatus:async()=>{
  await ensureOffscreen();
  const value=await chrome.runtime.sendMessage({type:'catalog:socket-status'});
  return value?.connected===true;
}});
const inlineRegistry=createInlineRegistry({
 extensionId:chrome.runtime.id,now:Date.now,
 bootstrap:()=>productBridge().bootstrap(),
 connect:async bootstrap=>{
  const client=await connectTerminal(bootstrap);
  // Chrome116+ keeps an active WebSocket worker alive when traffic is exchanged.
  // Only maintain it while a launch or a known reply is active; PTYs live in native.
  const timer=setInterval(()=>{
   if(client.closed||!inlineRegistry.isBusy()){clearInterval(timer);client.close();return;}
   void client.request({op:'list',appId:client.identity.appId}).catch(()=>client.close());
  },20000);
  return client;
 },
 resume:async(bootstrap,command)=>SessionSchema.nullable().parse(await requestCapture(bootstrap,command)),
 rebind:async(bootstrap,command)=>SessionSchema.nullable().parse(await requestCapture(bootstrap,command)),
 popupUrl:chrome.runtime.getURL('popup.html'),tabs:chrome.tabs,windows:chrome.windows,
 refreshTab:async tabId=>{await chrome.tabs.sendMessage(tabId,{type:'inline:refresh'},{frameId:0});},
 read:async()=>{await chrome.storage.local.setAccessLevel({accessLevel:'TRUSTED_CONTEXTS'});return (await chrome.storage.local.get('noscratchInlineSessions')).noscratchInlineSessions??{version:1,records:[]};},
 write:async state=>{await chrome.storage.local.set({noscratchInlineSessions:state});},
 notifyParent:async(owner,message)=>{await chrome.tabs.sendMessage(owner.tabId,message,{documentId:owner.documentId});},
});
const inlineFailure=(error:object|string)=>{
 const raw=error instanceof Error?error.message:String(error),code=/^[A-Z_]{2,64}$/.test(raw)?raw:'INLINE_FAILED';
 return {code,message:code==='UPGRADE_REQUIRED'?'Noscratchアプリを更新してから、メッセージの「自分のLLMで安全に送信」を押してください。':code==='TARGET_MISMATCH'?'対象の表示または接続が変わりました。メッセージの「自分のLLMで安全に送信」から開き直してください。':code==='OUTCOME_UNKNOWN'?'応答を確認できません。入力は再送されません。':terminalConnectionFailure(code).error};
};
chrome.tabs.onRemoved.addListener(tabId=>inlineRegistry.invalidateTab(tabId));
chrome.tabs.onUpdated.addListener((tabId,info)=>{if(info.status==='loading')inlineRegistry.invalidateTab(tabId);});
const permissions=createPermissions({
  extensionId:chrome.runtime.id,popupUrl:chrome.runtime.getURL('popup.html'),
  read:async()=>{await chrome.storage.local.setAccessLevel({accessLevel:'TRUSTED_CONTEXTS'});return (await chrome.storage.local.get('noscratchPermissions')).noscratchPermissions??{};},
  write:async settings=>{await chrome.storage.local.set({noscratchPermissions:settings});},now:Date.now,
  changed:count=>{void chrome.action.setBadgeText({text:count?String(count):''});void chrome.action.setBadgeBackgroundColor({color:'#0a84ff'});void chrome.action.setTitle({title:count?'Noscratch — 実行の確認を待っています':'Noscratch — 接続とツール'});},
});
const requestReply:Parameters<typeof createReplySettings>[0]['request']=async command=>{const b=await productBridge().bootstrap(),c=await connectTerminal(b);try{return await c.request({...command,appId:c.identity.appId});}finally{c.close();}};
const replySettings=createReplySettings({extensionId:chrome.runtime.id,popupUrl:chrome.runtime.getURL('popup.html'),onboardingUrl:chrome.runtime.getURL('onboarding.html'),request:requestReply});
// Selected text saved as knowledge from the context menu; the save goes to the service like a reply request.
// Unexpected failures are logged by fixed message only, like the side panel's.
const KNOWLEDGE_REPORTS={KNOWLEDGE_MENU_FAILED:'Noscratchのナレッジ保存メニューを登録できませんでした。拡張を再読み込みしてください。',KNOWLEDGE_MENU_UPDATE_FAILED:'Noscratchのナレッジ保存メニューを更新できませんでした。',KNOWLEDGE_SAVE_FAILED:'Noscratchのナレッジ保存で予期しないエラーが起きました。'} as const;
const reportKnowledge=(code:keyof typeof KNOWLEDGE_REPORTS)=>console.error(KNOWLEDGE_REPORTS[code]);
// Callbacks, not promises: contextMenus returns promises only from Chrome 123 (minimum is 116).
// The update error text is matched only to tell a missing item from a failure; it is never shown.
const knowledgeCapture=createKnowledgeCapture({report:reportKnowledge,menus:{update:(id,props)=>new Promise<void>((resolve,reject)=>{chrome.contextMenus.update(id,props,()=>{const error=chrome.runtime.lastError;if(error)reject(Error(error.message??'MENU_UPDATE_FAILED'));else resolve();});}),create:item=>new Promise<void>((resolve,reject)=>{chrome.contextMenus.create(item,()=>{if(chrome.runtime.lastError)reject(Error('MENU_CREATE_FAILED'));else resolve();});})},request:command=>gate.run(async()=>{const b=await productBridge().bootstrap(),c=await connectTerminal(b);try{return await c.request({...command,appId:c.identity.appId});}finally{c.close();}}),...knowledgeScripting(chrome.scripting)});
// Without the menus API (permission missing) only this feature is off; replies keep working.
if(chrome.contextMenus)registerKnowledgeMenu({onInstalled:chrome.runtime.onInstalled,onStartup:chrome.runtime.onStartup,onClicked:chrome.contextMenus.onClicked},knowledgeCapture,reportKnowledge);else reportKnowledge('KNOWLEDGE_MENU_FAILED');
const setup=createSetupCoordinator({extensionId:chrome.runtime.id,popupUrl:chrome.runtime.getURL('popup.html'),onboardingUrl:chrome.runtime.getURL('onboarding.html'),read:provider=>requestReply({op:'reply-readiness',provider}),tabs:{query:()=>chrome.tabs.query({}),create:async url=>{await chrome.tabs.create({url});},update:async(id,url)=>{await chrome.tabs.update(id,{active:true,...(url?{url}:{})});}}});
chrome.runtime.onMessage.addListener((message, sender, respond)=>{
  if(sender.id!==chrome.runtime.id || !message || typeof message!=='object') return;
  if(message.type==='receipt:read'||message.type==='receipt:write'){
    if(sender.url!==chrome.runtime.getURL('offscreen/offscreen.html')||sender.tab)return;
    const parsed=z.discriminatedUnion('type',[z.strictObject({type:z.literal('receipt:read')}),z.strictObject({type:z.literal('receipt:write'),ids:ReceiptIds})]).safeParse(message);
    if(!parsed.success)return;
    void (async()=>{if(parsed.data.type==='receipt:read')return {ids:ReceiptIds.parse((await chrome.storage.local.get('slackTerminalUncertainMutations')).slackTerminalUncertainMutations??[])};await chrome.storage.local.set({slackTerminalUncertainMutations:parsed.data.ids});return {ok:true};})().then(respond,()=>respond({error:'RECEIPT_STORAGE_UNAVAILABLE'}));return true;
  }
  if(typeof message.type==='string'&&message.type.startsWith('setup:')){void gate.run(()=>setup.handle(message,sender)).then(respond,()=>respond({status:'setup-required',code:'APP_REQUIRED',error:'MacのアプリケーションからNoscratchを起動し、初期設定を確認してください。'}));return true;}
  if(typeof message.type==='string'&&message.type.startsWith('onboarding:')){void gate.run(()=>replySettings(message,sender)).then(respond,error=>respond({error:error instanceof Error?error.message:'返信設定を保存できません。'}));return true;}
  if(typeof message.type==='string'&&message.type.startsWith('replies:')){
    void gate.run(()=>inlineRegistry.replies(message,sender)).then(respond,error=>respond({status:'error',...inlineFailure(error)}));return true;
  }
  if(typeof message.type==='string'&&message.type.startsWith('inline:')){
    void gate.run(()=>inlineRegistry.handle(message,sender)).then(respond,error=>respond({status:'error',...inlineFailure(error)}));return true;
  }
  if(typeof message.type==='string'&&message.type.startsWith('permissions:')){
    void permissions.handle(message,sender).then(respond,()=>respond({error:'許可設定を保存・確認できませんでした。再試行してください。'}));return true;
  }
  if(message.type==='bridge:cancel'&&sender.url===chrome.runtime.getURL('offscreen/offscreen.html')&&!sender.tab){
    permissions.cancel(typeof message.id==='string'?message.id:undefined);respond({ok:true});return;
  }
  if(typeof message.type==='string'&&message.type.startsWith('update:')){void updater.handle(message,sender).then(respond);return true;}
  if(message.type==='catalog:status'){void catalogStatus(message,sender).then(respond);return true;}
  if(TERMINAL_MESSAGE_TYPES.has(message.type)) {
    void gate.run(()=>productBridge().handle(message,sender)).then(result=>{
      const failure=z.object({error:z.string(),code:z.string().optional()}).safeParse(result);
      respond(failure.success?terminalConnectionFailure(failure.data.code||'CAPTURE_UNAVAILABLE'):result);
    },error=>{const failure=terminalConnectionFailure(error instanceof Error?error.message:'CAPTURE_UNAVAILABLE');console.warn('[noscratch] terminal request failed',message.type,failure.code);respond(failure);});
    return true;
  }
  if(message.type==='reply-focus-tab' && sender.url===chrome.runtime.getURL('offscreen/offscreen.html') && !sender.tab){
    void focusTabResult(message,chrome.tabs,chrome.windows).then(respond,()=>respond({error:'NOT_READY'}));
    return true;
  }
  if(message.type==='bridge:execute' && sender.url===chrome.runtime.getURL('offscreen/offscreen.html') && !sender.tab) {
    void gate.run(()=>permissions.run(message.request,(check,target)=>executeRequest(message.request,chrome.scripting,chrome.tabs,check,target),()=>captureExecutionTarget(message.request))).then(respond, error=>respond({id:message.request?.id,error:error instanceof Error && ['TARGET_MISMATCH','CAPABILITY_UNAVAILABLE','PROVIDER_READ_FAILED','OUTCOME_UNKNOWN','UPLOAD_FAILED','UPDATE_PREPARING','PERMISSION_OFF','PERMISSION_DENIED','PERMISSION_CANCELLED','PERMISSION_CHANGED','PERMISSION_BUSY','APPROVAL_EXPIRED','UPGRADE_REQUIRED','PERMISSION_STORAGE_UNAVAILABLE'].includes(error.message)?error.message:'NOT_READY'}));
    return true;
  }
  return;
});
chrome.runtime.onInstalled.addListener(details=>{void ensureOffscreen().catch(()=>{});void setup.installed(details).catch(()=>{});});
chrome.runtime.onStartup.addListener(()=>void ensureOffscreen());
chrome.alarms.onAlarm.addListener(alarm=>{if(alarm.name==='slack-terminal-bridge')void ensureOffscreen();});
void chrome.alarms.create('slack-terminal-bridge',{periodInMinutes:0.5});
void ensureOffscreen().catch(()=>{});

// Keep side-panel registration independent of bridge/permission startup.
void configureSidePanel().catch(()=>console.error('Noscratchのサイドパネルを準備できませんでした。拡張を再読み込みしてください。'));

// Report only fixed diagnostic codes, never event messages or page content.
let lastErrorReport=0;
function reportExtensionError(code:'RENDERER_ERROR'|'UNHANDLED_REJECTION'){
 const time=Date.now();if(time-lastErrorReport<60000)return;lastErrorReport=time;
 void chrome.runtime.sendNativeMessage('com.nowly.slack_terminal',{type:'diagnostic',protocolVersion:2,code}).catch(()=>{});
}
self.addEventListener('error',()=>reportExtensionError('RENDERER_ERROR'));
self.addEventListener('unhandledrejection',()=>reportExtensionError('UNHANDLED_REJECTION'));
