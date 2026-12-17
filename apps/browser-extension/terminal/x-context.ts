// X (x.com) page adapter for the inline reply cards. Posts get 「LLMでリプライ」
// and 「LLMで引用」; the home composer gets 「LLMでポスト」. Selectors use X's
// data-testid attributes, which X may change without notice.
import type { CapturedMessage, Cta, FetchThread, ReplyMode, ReplyTarget } from './content-script-globals.js';
(() => {
  const composeMark = 'data-noscratch-x-compose';
  const rows = `article[data-testid="tweet"], [${composeMark}]`;
  const handlePath = /^\/([A-Za-z0-9_]{1,15})$/;
  const statusPath = /^\/[A-Za-z0-9_]{1,15}\/status\/(\d{1,25})$/;
  const postCtas: readonly Cta[] = [{ mode: 'reply', label: 'LLMでリプライ', badge: 'リプライ' }, { mode: 'quote', label: 'LLMで引用', badge: '引用' }];
  const composeCtas: readonly Cta[] = [{ mode: 'post', label: 'LLMでポスト', badge: 'ポスト' }];
  const missing = 'Xのアカウントと対象のポストを確認できません。ログインを確認し、ページを再読み込みしてください。';
  const textOf = (element: Element | undefined) => ((element instanceof HTMLElement ? element.innerText : '') || element?.textContent || '').trim();
  const handle = () => document.querySelector('a[data-testid="AppTabBar_Profile_Link"]')?.getAttribute('href')?.match(handlePath)?.[1] ?? null;
  const hex = (digest: ArrayBuffer) => [...new Uint8Array(digest)].map(n => n.toString(16).padStart(2, '0')).join('').slice(0, 24).toUpperCase();
  const digest = async (value: string) => 'XA' + hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
  // identity() is synchronous, so the account hash is computed once per handle;
  // subscribers are told when it is ready so buttons appear on a quiet page.
  let hashed = { handle: '', workspaceId: '' }, pending = '';
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
  const workspace = (): string | null => {
    const current = handle()?.toLowerCase();
    if (!current) return null;
    if (hashed.handle === current) return hashed.workspaceId;
    if (pending !== current) {
      pending = current;
      void digest(current).then(
        workspaceId => {
          if (handle()?.toLowerCase() !== current) return;
          hashed = { handle: current, workspaceId };
          for (const listener of listeners) listener();
        },
        () => { if (pending === current) pending = ''; },
      );
    }
    return null;
  };
  const isCompose = (row: Element) => row.hasAttribute(composeMark);
  function statusId(article: Element): string | null {
    for (const time of article.querySelectorAll('a[href*="/status/"] time')) {
      const link = time.closest('a');
      if (!link || time.closest('article') !== article || link.parentElement?.closest('[role="link"]')) continue;
      const id = new URL(link.getAttribute('href') || '', location.origin).pathname.match(statusPath)?.[1];
      if (id) return id;
    }
    return null;
  }
  const ownText = (article: Element) => textOf([...article.querySelectorAll('[data-testid="tweetText"]')].find(node => node.closest('article') === article && !node.closest('[role="link"]')));
  function author(article: Element): string {
    for (const link of article.querySelectorAll('[data-testid="User-Name"] a[href]')) {
      const name = (link.getAttribute('href') || '').match(handlePath)?.[1];
      if (name) return name;
    }
    return '';
  }
  const composerBox = () => document.querySelector('[data-testid="primaryColumn"] [data-testid="tweetTextarea_0"]');
  // Mark the innermost container holding both the home editor and its post button.
  function prepareRows() {
    const box = location.pathname === '/home' ? composerBox() : null;
    let container: Element | null = box?.parentElement ?? null;
    while (container && !container.querySelector('[data-testid="tweetButtonInline"]')) container = container.parentElement;
    for (const marked of document.querySelectorAll(`[${composeMark}]`)) if (marked !== container) marked.removeAttribute(composeMark);
    container?.setAttribute(composeMark, '');
    workspace();
  }
  const read = (row: Element): CapturedMessage | null => {
    const me = handle();
    if (!me) return null;
    if (isCompose(row)) return location.pathname === '/home' ? { ts: 'home', author: '@' + me, text: '' } : null;
    if (!row.matches('article[data-testid="tweet"]')) return null;
    const ts = statusId(row);
    return ts ? { ts, author: author(row).slice(0, 200), text: ownText(row) } : null;
  };
  const ctas = (row: Element): readonly Cta[] => (isCompose(row) ? composeCtas : postCtas);
  const identity = (row: Element, mode?: ReplyMode): ReplyTarget | null => {
    const workspaceId = workspace(), message = read(row);
    if (!workspaceId || !message || !mode || !ctas(row).some(cta => cta.mode === mode)) return null;
    return { provider: 'x', workspaceId, channelId: message.ts, threadTs: mode, messageTs: message.ts };
  };
  async function capture(row: Element, stillCurrent: () => boolean, _fetchThread?: FetchThread, mode?: ReplyMode) {
    const me = handle(), selected = read(row);
    if (!me || !selected || !mode || !ctas(row).some(cta => cta.mode === mode)) throw Error(missing);
    const workspaceId = await digest(me.toLowerCase());
    if (!stillCurrent() || handle() !== me) throw Error('対象のポストまたはアカウントが切り替わりました。');
    const base = { provider: 'x', mode, workspaceId, workspaceName: 'X · @' + me, accountHandle: me, threadTs: mode, completeness: 'partial' };
    if (mode === 'post') {
      const memo = textOf(composerBox() ?? undefined);
      if (memo.length > 1000) throw Error('投稿欄のメモが長すぎます（1000文字まで）。');
      return { ...base, channelId: 'home', messageTs: 'home', messages: [], memo, note: memo ? '投稿欄のメモを題材にします。' : '投稿欄は空です。何について投稿するかをターミナルで伝えてください。' };
    }
    if (selected.text.length > 16000) throw Error('このポストは長すぎるため読み取れません。');
    const visible = [...document.querySelectorAll('article[data-testid="tweet"]')].map(read).filter(message => message !== null);
    const index = visible.findIndex(m => m.ts === selected.ts);
    const nearby = new Set(visible.slice(Math.max(0, index - 30), index + 11));
    let budget = JSON.stringify(selected).length;
    const messages = visible.filter(m => {
      if (m.ts === selected.ts) return true;
      const size = JSON.stringify(m).length;
      if (!nearby.has(m) || m.text.length > 16000 || budget + size > 22000) return false;
      budget += size;
      return true;
    });
    return { ...base, channelId: selected.ts, messageTs: selected.ts, messages, note: `画面に表示されているポストから${messages.length}件を取得しました。未表示のポスト・画像・動画の内容は含みません。` };
  }
  // A post is a flex row (avatar | content); mount the card in the content
  // column: the lowest container holding both the author name and the actions.
  const anchor = (row: Element): Element => {
    if (isCompose(row)) return row;
    const name = row.querySelector('[data-testid="User-Name"]');
    let node: Element | null = row.querySelector('[role="group"]');
    while (node && node !== row && !(name && node.contains(name))) node = node.parentElement;
    return node ?? row;
  };
  const ctaHost = (row: Element): Element =>
    (isCompose(row) ? row.querySelector('[data-testid="tweetButtonInline"]')?.parentElement : row.querySelector('[role="group"]')) ?? row;
  const knowledgeWorkspace = async (): Promise<string | null> => { const me = handle()?.toLowerCase(); if (!me) return null; const id = await digest(me); return handle()?.toLowerCase() === me ? id : null; };
  globalThis.xReplyCapture = { rows, read, capture, identity, anchor, ctas, ctaHost, prepareRows, subscribe, knowledgeWorkspace, selection: (row: Element) => [handle(), read(row)?.ts, location.pathname] };
})();
