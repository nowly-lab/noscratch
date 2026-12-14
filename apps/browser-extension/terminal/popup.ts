import {EXTENSION_NOT_ALLOWED_MESSAGE} from './connection-errors.js';
import {syncPermissionSelect} from './permission-select.js';
import {watchActiveReplyProvider} from './active-reply-provider.js';
import {installReplyOnboarding} from './reply-onboarding.js';
import type {ReplyProvider} from '@slack-terminal/runtime/reply-preferences';
import {ToolNames, type PermissionState, type SettingsValue} from './permissions.js';
import {UpdateStatus} from './update.js';
import {CatalogStatus,Catalog,renderCatalog} from './catalog.js';
import {renderReplySessions,type ReplyRow} from './reply-sessions.js';
const root=document.querySelector<HTMLElement>('#tools')!,status=document.querySelector<HTMLElement>('#status')!,count=document.querySelector<HTMLElement>('#count')!;
const states={ready:'接続済み',connecting:'ブラウザーの接続を準備中',unavailable:'MacのアプリケーションからNoscratchを起動してください。',STOPPED:'MacのアプリケーションからNoscratchを起動し、再確認してください。',AUTH_FAILED:'認証に失敗しました。Noscratchの接続設定を確認してください。',UPGRADE_REQUIRED:'アプリと拡張の更新が必要です。',UPDATE_PENDING:'アプリの更新を適用中です。完了すると自動的に再接続します。',EXTENSION_NOT_ALLOWED:EXTENSION_NOT_ALLOWED_MESSAGE};
async function refresh(){
 try{const value=CatalogStatus.parse(await chrome.runtime.sendMessage({type:'catalog:status'}));status.textContent=states[value.state];status.dataset.state=value.state;document.querySelector('#native-versions')?.remove();if(value.appVersion||value.runtimeVersion){const line=document.createElement('p');line.id='native-versions';line.textContent=`アプリ ${value.appVersion??'不明'} · ランタイム ${value.runtimeVersion??'不明'}`;document.querySelector('#versions')!.after(line);}}
 catch{status.textContent=states.unavailable;status.dataset.state='unavailable';}
}
void fetch(chrome.runtime.getURL('tool-catalog.json')).then(response=>{if(!response.ok)throw Error('CATALOG_UNAVAILABLE');return response.json();}).then(raw=>{const data=Catalog.parse(raw);renderCatalog(root,data,permissionSelect);void refreshPermissions();count.textContent=data.tools.length+'個のツール';}).catch(()=>{root.textContent='ツール一覧を読み込めませんでした。拡張を更新してください。';});
document.querySelector('#refresh')!.addEventListener('click',()=>void refresh());
void refresh();
const replySessions=document.querySelector<HTMLElement>('#reply-sessions')!;
const sendReply=(message:object)=>chrome.runtime.sendMessage(message) as Promise<unknown>;
async function refreshReplies(){
 try{const value=await chrome.runtime.sendMessage({type:'replies:list'}) as {replies?:ReplyRow[]}|undefined;if(Array.isArray(value?.replies))renderReplySessions(replySessions,value.replies,async message=>{const result=await sendReply(message);void refreshReplies();return result;});}
 catch{/* The section keeps its last rows until the background answers again. */}
}
void refreshReplies();
const timer=setInterval(()=>{void refresh();void refreshPermissions();void refreshReplies();},1000);window.addEventListener('pagehide',()=>clearInterval(timer),{once:true});

async function refreshUpdate(type='update:status'){
 const check=document.querySelector<HTMLButtonElement>('#check-update')!,apply=document.querySelector<HTMLButtonElement>('#apply-update')!;
 check.disabled=true;apply.disabled=true;
 try{
  const value=UpdateStatus.parse(await chrome.runtime.sendMessage({type}));
  document.querySelector('#versions')!.textContent=`拡張 ${value.installedVersion}${value.pendingVersion?' → '+value.pendingVersion+' (適用待ち)':''}`;
  document.querySelector('#update-status')!.textContent=value.message;
  document.querySelector<HTMLButtonElement>('#acknowledge-outcomes')!.hidden=!value.unresolvedMutations;
  apply.hidden=!value.pendingVersion||value.state==='development';
  check.disabled=value.state==='development'||value.state==='installing';apply.disabled=value.state==='installing';
 }catch{document.querySelector('#update-status')!.textContent='更新状態を確認できません。再試行してください。';check.disabled=false;apply.disabled=false;}
}
document.querySelector('#check-update')!.addEventListener('click',()=>void refreshUpdate('update:check'));
document.querySelector('#apply-update')!.addEventListener('click',()=>void refreshUpdate('update:apply'));
void refreshUpdate();

document.querySelector('#acknowledge-outcomes')!.addEventListener('click',()=>{if(window.confirm('Slack / Chatworkの送信履歴を実際に確認しましたか？結果不明の送信を自動再送せず、更新の保留だけを解除します。'))void refreshUpdate('update:acknowledge-outcomes');});


document.querySelector("#all-auto")!.addEventListener("click",()=>void changePermission({type:"permissions:all-auto"}));
let changing=false,lastPending="";
const labels:Record<string,string>={off:"Off",ask:"Ask",auto:"Auto"};
function permissionSelect(scope:string,inherit:boolean){
 const select=document.createElement("select");select.dataset.scope=scope;
 select.setAttribute("aria-label",scope+" の実行許可");select.disabled=true;
 for(const mode of [...(inherit?["inherit"]:[]),"off","ask","auto"]){
  const option=document.createElement("option");option.value=mode;option.textContent=mode==="inherit"?"既定値を使用":labels[mode];select.append(option);
 }
 select.addEventListener("change",()=>{void changePermission({type:"permissions:set",scope,mode:select.value});});
 return select;
}
function showPermissionError(message:string){
 const error=document.querySelector<HTMLElement>("#permission-error")!;error.hidden=!message;error.textContent=message;
}
async function changePermission(message:object){
 changing=true;document.querySelectorAll<HTMLSelectElement>("select[data-scope]").forEach(select=>select.disabled=true);
 try{await permissionMessage(message);showPermissionError("");}catch{showPermissionError("許可設定を保存できませんでした。処理は中断されました。再試行してください。");}
 finally{changing=false;await refreshPermissions();}
}
async function permissionMessage(message:object):Promise<PermissionState>{
 const value=await chrome.runtime.sendMessage(message);
 if(!value||value.error||!value.settings||!Array.isArray(value.pending))throw Error("PERMISSIONS_UNAVAILABLE");
 return value as PermissionState;
}
async function refreshPermissions(){
 if(changing)return;
 try{
  const value=await permissionMessage({type:"permissions:status"});
  if(changing)return;
  document.querySelectorAll<HTMLSelectElement>("select[data-scope]").forEach(select=>{
   const scope=select.dataset.scope!,provider=scope.split("__")[0] as keyof SettingsValue["providers"];
   const tool=ToolNames.find(name=>name===scope);
   const mode=tool?(value.settings.tools[tool]??"inherit"):(value.settings.providers[provider]??"auto");
   const inherited=value.settings.providers[provider]??"auto";
   syncPermissionSelect(select,mode,inherited);
  });
  const signature=JSON.stringify(value.pending);
  if(signature!==lastPending){lastPending=signature;renderApprovals(value);}
 }catch{showPermissionError("実行許可を確認できません。拡張を再読み込みしてください。");document.querySelectorAll<HTMLSelectElement>("select[data-scope]").forEach(select=>select.disabled=true);}
}
function renderApprovals(value:PermissionState){
 const region=document.querySelector<HTMLElement>("#approvals")!,list=document.querySelector<HTMLElement>("#approval-list")!;
 region.hidden=!value.pending.length;list.replaceChildren();
 for(const request of value.pending){
  const card=document.createElement("article");card.className="approval-card";
  const heading=document.createElement("h3");heading.textContent=request.tool;
  const target=document.createElement("p");target.textContent=request.targetUrl??("対象タブ "+request.tabId);
  const expiry=document.createElement("p");expiry.textContent="確認待ち · "+new Date(request.expiresAt).toLocaleTimeString()+" まで";
  const args=document.createElement("pre");args.textContent=JSON.stringify(request.arguments,null,2);
  const actions=document.createElement("div");actions.className="approval-actions";
  for(const allow of [false,true]){
   const button=document.createElement("button");button.type="button";button.textContent=allow?"1回だけ許可":"拒否";if(allow)button.className="approve";
   button.addEventListener("click",()=>{actions.querySelectorAll("button").forEach(b=>b.disabled=true);void permissionMessage({type:"permissions:decide",id:request.id,allow}).then(()=>showPermissionError(""),()=>showPermissionError("確認が期限切れ、または取り消されました。操作元から再試行してください。")).finally(()=>void refreshPermissions());});
   actions.append(button);
  }
  card.append(heading,target,expiry,args,actions);list.append(card);
 }
}
void refreshPermissions();

let replyOnboarding:ReturnType<typeof installReplyOnboarding>|undefined;
const onboardingRoot=document.querySelector<HTMLElement>('#reply-onboarding')!;
const showReplyProvider=(provider:ReplyProvider)=>{
 replyOnboarding?.dispose();onboardingRoot.replaceChildren();
 replyOnboarding=installReplyOnboarding(onboardingRoot,message=>chrome.runtime.sendMessage(message),provider);
};
showReplyProvider('slack');
const activeProvider=watchActiveReplyProvider(showReplyProvider);
window.addEventListener('pagehide',()=>{activeProvider.dispose();replyOnboarding?.dispose();},{once:true});

document.querySelector('#open-setup')!.addEventListener('click',()=>{const site=document.querySelector<HTMLSelectElement>('[name=site]')?.value;void chrome.runtime.sendMessage({type:'setup:open',provider:site==='chatwork'||site==='gmail'||site==='x'||site==='teams'?site:'slack'});});
