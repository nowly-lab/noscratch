import type { ExtensionMessage } from './content-script-globals.js';
// Every supported service, Gmail included, shows the same status chip under the
// message. The terminal itself is in the Noscratch Mac app.
(() => {
  const has = <K extends string>(value: unknown, key: K): value is Record<K, unknown> => typeof value === 'object' && value !== null && key in value;
  const prop = (value: unknown, key: string): unknown => has(value, key) ? value[key] : undefined;
  const sendMessage = (message: ExtensionMessage): Promise<unknown> => chrome.runtime.sendMessage(message);
  const gmail = location.origin === "https://mail.google.com";
  const chatwork = ["https://www.chatwork.com", "https://chatwork.com"].includes(location.origin);
  const x = location.origin === "https://x.com";
  const teams = location.origin === "https://teams.live.com";
  if (window.top !== window || (!gmail && !chatwork && !x && !teams && location.origin !== "https://app.slack.com")) return;
  if(!globalThis.noscratchInlinePanels||!globalThis.noscratchReplyPreparation){console.error('Noscratchの表示部品が見つかりません。拡張を更新してページを再読み込みしてください。');return;}
  const controller=globalThis.noscratchInlinePanels.create({adapter:()=>gmail?globalThis.gmailReplyCapture:teams?globalThis.teamsReplyCapture:x?globalThis.xReplyCapture:chatwork?globalThis.chatworkReplyCapture:globalThis.slackReplyCapture,send:sendMessage});
  chrome.runtime.onMessage.addListener((message:unknown,sender:chrome.runtime.MessageSender,respond:(response:unknown)=>void)=>{const type=prop(message,'type');if(sender.id===chrome.runtime.id&&typeof type==='string'&&type.startsWith('inline:'))respond(controller.handleMessage(message));});
  void controller.start();
})();
