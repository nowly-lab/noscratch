import type { CapturedMessage, ReplyTarget } from './content-script-globals.js';
(() => {
  const textOf = (element: Element) => (element instanceof HTMLElement ? element.innerText : '') || element.textContent || '';
  const rows = '.adn[data-legacy-message-id]';
  const emailPattern = /[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
  const account = () => [...document.querySelectorAll('a[aria-label]')].filter(a => /Google/.test(a.getAttribute('aria-label') || '')).map(a => (a.getAttribute('aria-label') ?? '').match(emailPattern)?.[0]?.toLowerCase()).find(Boolean);
  const read = (row: Element): CapturedMessage | null => {
    const ts = row.getAttribute('data-legacy-message-id'),body = row.querySelector('.a3s');
    if (!row.matches(rows) || ts === null || !/^[a-f0-9]{8,32}$/.test(ts) || !body) return null;
    const sender = row.querySelector('.gD[email]');
    return {ts,author:((sender?.getAttribute('name') || sender?.textContent || '')+' <'+(sender?.getAttribute('email') || '')+'>').slice(0,200),text:textOf(body).trim()};
  };
  const threadOf = (row: Element) => (row.closest('[role="main"]') || document).querySelector('.hP[data-legacy-thread-id]')?.getAttribute('data-legacy-thread-id') ?? null;
  const workspaceOf = async (email: string) => 'GM'+[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(email)))].map(n=>n.toString(16).padStart(2,'0')).join('').slice(0,24).toUpperCase();
  // identity() is synchronous, so the account hash is computed once per account;
  // subscribers are told when it is ready so the reply button appears on a quiet page.
  let hashed = { email: '', workspaceId: '' }, pending = '';
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
  const workspace = (): string | null => {
    const email = account();
    if (!email) return null;
    if (hashed.email === email) return hashed.workspaceId;
    if (pending !== email) {
      pending = email;
      void workspaceOf(email).then(
        workspaceId => { if (account() !== email) return; hashed = { email, workspaceId }; for (const listener of listeners) listener(); },
        () => { if (pending === email) pending = ''; },
      );
    }
    return null;
  };
  const identity = (row: Element): ReplyTarget | null => {
    const message = read(row), thread = threadOf(row), workspaceId = workspace();
    if (!message || !workspaceId || !thread || !/^[a-f0-9]{8,32}$/.test(thread)) return null;
    return { provider: 'gmail', workspaceId, channelId: thread, threadTs: thread, messageTs: message.ts };
  };
  // The reply button goes in the message header; the status chip under the message.
  const ctaHost = (row: Element): Element => row.querySelector('.gE') || row.querySelector('.gs') || row;
  const anchor = (row: Element): Element => row.querySelector('.gs') || row;
  async function capture(row: Element, stillCurrent: () => boolean) {
    const url=location.href,accountEmail=account(),selected=read(row);
    const root=row.closest('[role="main"]') || document;
    const heading=root.querySelector('.hP[data-legacy-thread-id]');
    const thread=heading?.getAttribute('data-legacy-thread-id');
    if (!selected || !accountEmail || !heading || typeof thread !== 'string' || !/^[a-f0-9]{8,32}$/.test(thread) || !/^\/mail\/u\/\d+\//.test(location.pathname)) throw Error('Gmailのアカウントと対象メールを確認できません。メールを開き直してください。');
    if (selected.text.length>16000) throw Error('本文が長すぎるため読み取れません。');
    const workspaceId=await workspaceOf(accountEmail);
    if (!stillCurrent() || url!==location.href || account()!==accountEmail) throw Error('対象メールまたはアカウントが切り替わりました。');
    const candidates=[...root.querySelectorAll(rows)].map(read).filter(message => message !== null);
    const messages: CapturedMessage[]=[];let budget=JSON.stringify(selected).length;
    for (const m of candidates) {
      if (m.ts===selected.ts) {messages.push(selected);continue;}
      const size=JSON.stringify(m).length;
      if (m.text.length<=16000 && budget+size<=22000 && messages.length<199) {messages.push(m);budget+=size;}
    }
    if (!messages.some(m=>m.ts===selected.ts)) messages.push(selected);
    return {provider:'gmail',workspaceId,workspaceName:'Gmail · '+accountEmail,accountEmail,sourceUrl:url,subject:(heading.textContent || '').trim().slice(0,500),channelId:thread,messageTs:selected.ts,threadTs:thread,messages,completeness:'partial',note:`読み取れたメール${messages.length}件を使用します。未展開・未取得のメール、添付内容は含みません。`};
  }
  const knowledgeWorkspace=async (): Promise<string | null>=>{const email=account();if(!email)return null;const id=await workspaceOf(email);return account()===email?id:null;};
  globalThis.gmailReplyCapture={rows,read,capture,identity,anchor,ctaHost,subscribe,knowledgeWorkspace,selection:(row: Element)=>[account(),threadOf(row)]};
})();
