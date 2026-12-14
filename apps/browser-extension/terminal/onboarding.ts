import {Provider,type ReplyProvider,type ReplyPreferences} from '@slack-terminal/runtime/reply-preferences';
import {installReplyOnboarding} from './reply-onboarding.js';
import {ReplyReadiness,setupInstruction,replySetupComplete} from './setup-state.js';
const state=document.querySelector<HTMLElement>('#setup-state')!,button=document.querySelector<HTMLButtonElement>('#setup-recheck')!,form=document.querySelector<HTMLElement>('#setup-form')!,root=document.querySelector<HTMLElement>('#reply-onboarding')!,done=document.querySelector<HTMLElement>('#setup-done')!;
let provider:ReplyProvider=Provider.catch('slack').parse(new URL(location.href).searchParams.get('provider')||'slack');
let ui:ReturnType<typeof installReplyOnboarding>|undefined,checking=false,queuedCheck=false;
const request=(message:object):Promise<object>=>chrome.runtime.sendMessage(message);
async function readiness(llm?:'claude'|'codex',site:ReplyProvider=provider){
 const raw=await request({type:'onboarding:readiness',provider:site,...(llm?{llm}:{})});
 if('error' in raw)throw Error(typeof raw.error==='string'?raw.error:'APP_REQUIRED');
 const result=ReplyReadiness.parse(raw);if(result.provider!==site)throw Error('TARGET_MISMATCH');return result;
}
async function validate(step:keyof ReplyPreferences['completed'],site:ReplyProvider,preferences:ReplyPreferences){
 if(step!=='llm')return;provider=site;const result=await readiness(preferences.llm);
 if(result.engine.state!=='ready')throw Error(setupInstruction(result.engine.code||'LLM_UPDATE_REQUIRED'));
}
async function check(){
 if(checking){queuedCheck=true;return;}checking=true;button.disabled=true;state.textContent='MacアプリとLLMの準備を確認しています…';state.dataset.state='checking';
 try{const site=provider,value=await readiness(undefined,site);if(site!==provider)return;form.hidden=value.engine.state==='app_required';
  if(value.engine.state==='app_required'){state.textContent=setupInstruction('APP_REQUIRED');state.dataset.state='blocked';done.hidden=true;document.querySelector('#mac-title')!.textContent='Noscratchアプリを起動してください';return;}
  if(!ui){ui=installReplyOnboarding(root,request,provider,{beforeComplete:validate,saved:async site=>{provider=site;await check();}});root.querySelector<HTMLDetailsElement>('details')!.open=true;root.querySelector<HTMLSelectElement>('[name=site]')!.addEventListener('change',event=>{provider=Provider.parse((event.target as HTMLSelectElement).value);done.hidden=true;void check();});await ui.ready;if(site!==provider)return;}
  const complete=replySetupComplete(value.preferences)&&value.engine.state==='ready';done.hidden=!complete;
  document.querySelector('#mac-title')!.textContent='Noscratchアプリに接続できました';
  state.textContent=value.engine.state==='ready'?(complete?'設定が完了しています。元のメッセージから始められます。':'接続できました。下の2つの必須項目を確認して、設定を保存してください。'):setupInstruction(value.engine.code||'LLM_UPDATE_REQUIRED');state.dataset.state=value.engine.state==='ready'?'ready':'blocked';
 }catch(error){const code=error instanceof Error?error.message:'';state.textContent=setupInstruction(['UPGRADE_REQUIRED','AUTH_FAILED','UPDATE_PENDING','UPDATE_PREPARING','EXTENSION_NOT_ALLOWED'].includes(code)?code:'APP_REQUIRED');document.querySelector('#mac-title')!.textContent=code==='EXTENSION_NOT_ALLOWED'?'接続の許可を待っています':'Noscratchアプリを起動してください';state.dataset.state='blocked';done.hidden=true;}
 finally{checking=false;button.disabled=false;if(queuedCheck){queuedCheck=false;void check();}}
}
button.addEventListener('click',()=>void check());void check();
