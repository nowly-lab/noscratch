import type { CapturedMessage, ReplyTarget } from './content-script-globals.js';
// Personal Microsoft Teams (teams.live.com/v2). The URL carries no chat id, so
// the open chat is the one both the Send button (data-track-thread-id) and the
// selected left-rail item name. The account is the MRI in the me-control avatar.
// Only messages with a 13-digit server id get a reply button; a just-sent
// message briefly shows a longer client id.
(() => {
  const CHAT = /^(48:notes|19:[A-Za-z0-9._@:-]{1,200})$/;
  const SERVER_ID = /^\d{13}$/;
  const rows = '[data-tid="message-pane-layout"] [data-tid="chat-pane-message"][data-mid]';
  const textOf = (element: Element) => {
    const copy = element.cloneNode(true) as HTMLElement;
    copy.querySelectorAll('img[alt]').forEach(img => img.replaceWith(img.getAttribute('alt') || ''));
    return ((element instanceof HTMLElement ? element.innerText : '') || copy.textContent || '').trim();
  };
  const account = () => {
    const src = document.querySelector('[data-tid="me-control-avatar"] img')?.getAttribute('src') || '';
    const mri = decodeURIComponent(src.match(/\/users\/([^/?#]+)\/profilepicture/)?.[1] || '');
    return /^8:live:[A-Za-z0-9._-]{1,120}$/.test(mri) ? mri : null;
  };
  const selectedChat = () => {
    const ids = [...document.querySelectorAll('[role="treeitem"][data-item-type="chat"]')].flatMap(item => {
      try {
        const names: unknown = JSON.parse(item.getAttribute('data-tabster') || '{}')?.observed?.names;
        return Array.isArray(names) && names.includes('LeftRailSelectedItem') ? names.filter((name): name is string => typeof name === 'string' && CHAT.test(name)) : [];
      } catch { return []; }
    });
    return ids.length === 1 ? ids[0]! : null;
  };
  const openChat = () => {
    const buttons = [...document.querySelectorAll('button[name="send"][data-track-thread-id]')];
    const id = buttons.length === 1 ? buttons[0]!.getAttribute('data-track-thread-id') : null;
    return id && CHAT.test(id) && id === selectedChat() ? id : null;
  };
  const read = (row: Element): CapturedMessage | null => {
    const ts = row.getAttribute('data-mid');
    if (!row.matches(rows) || !ts || !SERVER_ID.test(ts)) return null;
    const body = row.querySelector(`[id="content-${CSS.escape(ts)}"]`) ?? row;
    const author = row.closest('[data-tid="chat-pane-item"]')?.querySelector('[data-tid="message-author-name"]')?.textContent || '';
    return { ts, author: author.trim().slice(0, 200), text: textOf(body) };
  };
  const workspaceOf = async (mri: string) => 'TM' + [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(mri)))].map(n => n.toString(16).padStart(2, '0')).join('').slice(0, 24).toUpperCase();
  // identity() is synchronous, so the account hash is computed once per account;
  // subscribers are told when it is ready so the reply button appears on a quiet page.
  let hashed = { mri: '', workspaceId: '' }, pending = '';
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
  const workspace = (): string | null => {
    const mri = account();
    if (!mri) return null;
    if (hashed.mri === mri) return hashed.workspaceId;
    if (pending !== mri) {
      pending = mri;
      void workspaceOf(mri).then(
        workspaceId => { if (account() !== mri) return; hashed = { mri, workspaceId }; for (const listener of listeners) listener(); },
        () => { if (pending === mri) pending = ''; },
      );
    }
    return null;
  };
  const identity = (row: Element): ReplyTarget | null => {
    const message = read(row), chat = openChat(), workspaceId = workspace();
    if (!message || !chat || !workspaceId) return null;
    return { provider: 'teams', workspaceId, channelId: chat, threadTs: chat, messageTs: message.ts };
  };
  async function capture(row: Element, stillCurrent: () => boolean) {
    const mri = account(), chat = openChat(), selected = read(row);
    if (!mri || !chat || !selected) throw Error('Teamsのアカウントと開いているチャットを確認できません。チャットを開き直してください。');
    if (selected.text.length > 16000) throw Error('本文が長すぎるため読み取れません。');
    const workspaceId = await workspaceOf(mri);
    if (!stillCurrent() || account() !== mri || openChat() !== chat || !row.isConnected) throw Error('対象のチャットまたはアカウントが切り替わりました。');
    const candidates = [...document.querySelectorAll(rows)].map(read).filter(message => message !== null).reverse();
    const messages: CapturedMessage[] = [selected];
    let budget = JSON.stringify(selected).length;
    for (const m of candidates) {
      if (m.ts === selected.ts) continue;
      const size = JSON.stringify(m).length;
      if (m.text.length <= 16000 && budget + size <= 22000 && messages.length < 199) { messages.push(m); budget += size; }
    }
    const title = (document.querySelector('[data-tid="chat-title"]')?.textContent || '').trim().slice(0, 60);
    return { provider: 'teams', workspaceId, workspaceName: ('Teams · ' + (title || 'チャット')).slice(0, 200), accountId: mri, channelId: chat, threadTs: chat, messageTs: selected.ts, messages, completeness: 'partial', note: `画面に表示されているメッセージ${messages.length}件を使用します。表示されていない過去のメッセージ、添付内容は含みません。` };
  }
  const knowledgeWorkspace = async (): Promise<string | null> => { const mri = account(); if (!mri) return null; const id = await workspaceOf(mri); return account() === mri ? id : null; };
  globalThis.teamsReplyCapture = { rows, read, capture, identity, knowledgeWorkspace, anchor: (row: Element) => row, ctaHost: (row: Element) => row, subscribe, selection: () => [account(), openChat()] };
})();
