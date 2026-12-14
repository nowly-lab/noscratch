import type {ReplyProvider} from '@slack-terminal/runtime/reply-preferences';
function providerFor(url:string):ReplyProvider|null{
 try{const page=new URL(url);
  if(page.origin==='https://app.slack.com'&&page.pathname.startsWith('/client/'))return 'slack';
  if(['https://chatwork.com','https://www.chatwork.com'].includes(page.origin))return 'chatwork';
  if(page.origin==='https://mail.google.com'&&page.pathname.startsWith('/mail/'))return 'gmail';
  if(page.origin==='https://x.com')return 'x';
  if(page.origin==='https://teams.live.com')return 'teams';
 }catch{}
 return null;
}
export function watchActiveReplyProvider(changed:(provider:ReplyProvider)=>void,tabs:Pick<typeof chrome.tabs,'query'|'onActivated'|'onUpdated'>=chrome.tabs){
 let epoch=0,disposed=false,provider:ReplyProvider|null=null;
 async function refresh(){
  const current=++epoch;
  try{const active=await tabs.query({active:true,currentWindow:true});if(disposed||current!==epoch)return;
   const next=providerFor(active[0]?.url||'');
   if(next&&next!==provider){provider=next;changed(next);}
  }catch{}
 }
 const activated=()=>{void refresh();};
 const updated=(_id:number,change:{url?:string})=>{if(change.url)void refresh();};
 tabs.onActivated.addListener(activated);tabs.onUpdated.addListener(updated);void refresh();
 return {dispose(){disposed=true;epoch++;tabs.onActivated.removeListener(activated);tabs.onUpdated.removeListener(updated);}};
}
