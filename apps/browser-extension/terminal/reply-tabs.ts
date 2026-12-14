// Bring back the browser tab a reply was started from, or reopen its conversation.
export type ReplyTabs={
 get(id:number):Promise<{id?:number;windowId?:number;url?:string}>;
 update(id:number,properties:{active:true}):Promise<unknown>;
 create(properties:{url:string;active:true}):Promise<{id?:number}>;
};
export type ReplyWindows={update(id:number,properties:{focused:true}):Promise<unknown>};
// Only the services that host reply cards; anything else is never opened from a stored record.
const origins=new Set(['https://app.slack.com','https://www.chatwork.com','https://chatwork.com','https://x.com']);
export function isReopenableUrl(raw:string):boolean{
 try{const url=new URL(raw);return url.protocol==='https:'&&origins.has(url.origin);}catch{return false;}
}
export async function focusReplyTab(tabId:number,tabs:ReplyTabs,windows:ReplyWindows):Promise<'focused'|'closed'>{
 let tab:{windowId?:number};
 try{tab=await tabs.get(tabId);}catch{return 'closed';}
 await tabs.update(tabId,{active:true});
 if(typeof tab.windowId==='number')await windows.update(tab.windowId,{focused:true});
 return 'focused';
}
export async function reopenReplyConversation(url:string,tabs:ReplyTabs):Promise<number>{
 if(!isReopenableUrl(url))throw Error('TARGET_MISMATCH');
 const tab=await tabs.create({url,active:true});
 if(typeof tab.id!=='number')throw Error('TAB_UNAVAILABLE');
 return tab.id;
}
// Answer to the runtime's focus-tab request (the Mac app's 「元のタブを開く」), relayed by offscreen.
export async function focusTabResult(message:{tabId?:number},tabs:ReplyTabs,windows:ReplyWindows):Promise<{result:'ok'}|{error:'TAB_CLOSED'|'TARGET_MISMATCH'}>{
 const tabId=message.tabId;
 if(typeof tabId!=='number'||!Number.isSafeInteger(tabId)||tabId<=0)return {error:'TARGET_MISMATCH'};
 return await focusReplyTab(tabId,tabs,windows)==='focused'?{result:'ok'}:{error:'TAB_CLOSED'};
}
