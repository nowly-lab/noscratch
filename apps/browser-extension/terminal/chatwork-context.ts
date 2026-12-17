import type { CapturedMessage, ReplyTarget } from './content-script-globals.js';
(() => {
  const textOf = (element: Element) => (element instanceof HTMLElement ? element.innerText : '') || element.textContent || '';
  const rows = '._message[data-mid][data-rid]';
  const roomId = () => location.hash.match(/^#!rid(\d+)(?:-|$)/)?.[1];
  const read = (row: Element): CapturedMessage | null => {
    if (!row.matches(rows) || row.getAttribute('data-rid') !== roomId()) return null;
    const ts = row.getAttribute('data-mid'), body = row.querySelector('pre');
    if (ts === null || !/^\d{1,30}$/.test(ts) || !body) return null;
    return {ts, author: (row.querySelector('[data-testid="timeline_user-name"]')?.textContent || '').trim().slice(0,200), text: textOf(body).trim()};
  };
  async function capture(row: Element, stillCurrent: () => boolean) {
    const room = roomId(), selected = read(row);
    if (!room || !selected || !stillCurrent()) throw Error('対象のChatworkメッセージを確認できません。');
    if (selected.text.length > 16000) throw Error('このメッセージは長すぎるため読み取れません。');
    const visible = [...document.querySelectorAll(rows)].map(read).filter(message => message !== null);
    const index = visible.findIndex(m => m.ts === selected.ts);
    const nearby = visible.slice(Math.max(0,index-30),index+11);
    const messages = [selected]; let budget = JSON.stringify(selected).length;
    for (const m of nearby) {
      if (m.ts === selected.ts || m.text.length > 16000) continue;
      const n = JSON.stringify(m).length;
      if (budget+n > 22000) continue;
      messages.push(m); budget+=n;
    }
    messages.sort((a,b)=>a.ts.length-b.ts.length || a.ts.localeCompare(b.ts));
    return {provider:'chatwork', workspaceId:'CW'+room,workspaceName:'Chatwork · '+room,channelId:room,messageTs:selected.ts,threadTs:selected.ts,messages,completeness:'partial',note:`画面に表示されている会話から${messages.length}件を取得しました。未表示・閲覧制限のある履歴と添付内容は含みません。`};
  }
  const identity=(row: Element): ReplyTarget | null=>{const room=roomId(),message=read(row);return room&&message?{provider:'chatwork',workspaceId:'CW'+room,channelId:room,threadTs:message.ts,messageTs:message.ts}:null;};
  const anchor=(row: Element): Element=>row.querySelector('pre')?.parentElement||row;
  const knowledgeWorkspace=async (): Promise<string | null>=>{const room=roomId();return room?'CW'+room:null;};
  globalThis.chatworkReplyCapture = {rows,read,capture,identity,anchor,knowledgeWorkspace,selection:(row: Element)=>[roomId(),row.getAttribute('data-mid'),row.getAttribute('data-rid')]};
})();
