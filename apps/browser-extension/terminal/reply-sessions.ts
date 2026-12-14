// Side panel section: running replies, with a way back to the tab each one was started from.
export type ReplyRow={key:string;provider:string;label:string;tab:'open'|'closed';canReopen:boolean;pending?:boolean;unconfirmed?:boolean;problem?:string};
const services:Record<string,string>={slack:'Slack',chatwork:'Chatwork',gmail:'Gmail',x:'X'};
const outcomes:Record<string,string>={
 'not-closed':'元のタブがまだ開いています。「タブに戻る」を押してください。',
 'no-url':'この会話は開き直せません。Slack などで会話を開き、メッセージから起動し直してください。',
 'upgrade-required':'会話を開き直すには、Noscratch アプリの更新が必要です。',
 'ended':'このLLMは終了しました。',
 error:'操作できませんでした。少し待ってから再試行してください。',
};
const problems:Record<string,string>={
 TARGET_MISMATCH:'開き直したタブの会話を確認できませんでした。返信を始めた会話と同じものを開いてください。',
 SESSION_EXPIRED:'このLLMは終了しました。',
};
function el<K extends keyof HTMLElementTagNameMap>(tag:K,className:string,text?:string):HTMLElementTagNameMap[K]{
 const node=document.createElement(tag);node.className=className;if(text!==undefined)node.textContent=text;return node;
}
export function renderReplySessions(root:HTMLElement,rows:ReplyRow[],send:(message:object)=>Promise<unknown>):void{
 // The panel refreshes every second; rebuilding unchanged rows would eat a click in progress.
 const signature=JSON.stringify(rows);
 if(root.dataset.signature===signature)return;
 root.dataset.signature=signature;
 const title=el('div','section-title');title.append(el('h2','','実行中のLLM'));
 const notice=el('p','reply-session-notice');notice.setAttribute('role','status');notice.hidden=true;
 const list=el('div','reply-session-list');
 const act=async(message:object)=>{
  try{
   const result=await send(message),status=typeof result==='object'&&result!==null&&'status' in result?String(result.status):'';
   notice.textContent=outcomes[status]??'';notice.hidden=!notice.textContent;
  }catch{notice.textContent=outcomes.error??'';notice.hidden=false;}
 };
 if(!rows.length)list.append(el('p','reply-session-empty','実行中のLLMはありません'));
 for(const row of rows){
  const item=el('div','reply-session'),text=el('div','reply-session-text');
  text.append(el('strong','',`${services[row.provider]??row.provider}${row.label?' · '+row.label:''}`));
  if(row.tab==='closed'&&!row.pending)text.append(el('small','reply-session-closed','元のタブは閉じられています'));
  if(row.pending)text.append(el('small','reply-session-closed','会話を開いています…メッセージが表示されるとつながります'));
  if(row.unconfirmed)text.append(el('small','reply-session-problem','状態を確認できません。Noscratch アプリが起動しているか確認してください。'));
  const problem=row.problem?problems[row.problem]??problems.TARGET_MISMATCH:undefined;
  if(problem)text.append(el('small','reply-session-problem',problem));
  item.append(text);
  const button=(label:string,message:object)=>{const b=el('button','',label);b.type='button';b.addEventListener('click',()=>void act(message));item.append(b);};
  if(row.tab==='open')button('タブに戻る',{type:'replies:focus',key:row.key});
  else if(row.canReopen&&!row.pending)button('会話を開き直す',{type:'replies:reopen',key:row.key});
  list.append(item);
 }
 root.replaceChildren(title,notice,list);
}
