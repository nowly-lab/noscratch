import type { CapturedMessage, FetchThread, ReplyTarget } from './content-script-globals.js';
(() => {
  const has = <K extends string>(value: unknown, key: K): value is Record<K, unknown> => typeof value === 'object' && value !== null && key in value;
  const prop = (value: unknown, key: string): unknown => has(value, key) ? value[key] : undefined;
  const textOf = (element: Element) => (element instanceof HTMLElement ? element.innerText : '') || element.textContent || '';
  const isList = (value: unknown): value is readonly unknown[] => Array.isArray(value);
  const rows = '[data-message-id], .c-message_kit__message, .c-virtual_list__item[data-item-key]';
  const tsOf = (row: Element): string | null => {
    const value = row.getAttribute('data-ts') || row.getAttribute('data-message-id') || row.getAttribute('data-item-key') || '';
    const ts = value.match(/\d{10,16}\.\d{6}/)?.[0];
    if (ts) return ts;
    const href = row.querySelector('a[data-ts], a.c-timestamp')?.getAttribute('href') || '';
    const packed = href.match(/\/p(\d{10,16})(\d{6})(?:\?|$)/);
    return packed ? packed[1] + '.' + packed[2] : null;
  };
  const read = (row: Element): CapturedMessage | null => {
    const ts = tsOf(row);
    const body = row.querySelector('[data-qa="message-text"], .c-message_kit__text, .p-rich_text_section');
    if (!ts || !body) return null;
    return { ts, author: (row.querySelector('[data-qa="message_sender_name"], .c-message__sender, .c-message_kit__sender')?.textContent || '').trim().slice(0,200), text: textOf(body).trim() };
  };
  const paneSelector = '[data-qa="thread_view"], [data-qa="thread_panel"], .p-thread_view';
  const rootOf = (pane: Element): string | null => {
    const root = pane.querySelector('.p-thread_view__root, [data-qa="thread_parent_message"], [data-qa="thread_root"]');
    if (!root) return null;
    return tsOf(root) || [...root.querySelectorAll(rows)].map(tsOf).find(Boolean) || null;
  };
  const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
  async function capture(row: Element, stillCurrent: () => boolean, fetchThread?: FetchThread): Promise<unknown> {
    const parts = location.pathname.split('/');
    const workspaceId = parts[2];
    if (!/^[A-Z][A-Z0-9]{5,30}$/.test(workspaceId || '')) throw Error('Slackワークスペースを特定できません。');
    const permalink = [...row.querySelectorAll('a.c-timestamp[href], a[data-ts][href]')].map(a => a.getAttribute('href')).find(h => h !== null && /\/archives\/[CDG][A-Z0-9]+\/p\d+/.test(h) && h.includes('/p' + (tsOf(row) || '').replace('.', '')));
    const candidate = row.closest('[data-channel-id]')?.getAttribute('data-channel-id') || permalink?.match(/\/archives\/([CDG][A-Z0-9]+)/)?.[1] || parts[3];
    const channelId = typeof candidate === 'string' && /^[CDG][A-Z0-9]{5,30}$/.test(candidate) ? candidate : null;
    const selected = read(row);
    if (!selected) throw Error('このメッセージの本文を読み取れませんでした。');
    if (selected.text.length > 16000) throw Error('このメッセージは長すぎるため読み取れません。');
    const existingPane = row.closest(paneSelector);
    if (fetchThread) {
      if (!channelId) throw Error('対象メッセージのチャンネルを特定できません。');
      const linkedRoot = permalink ? new URL(permalink, location.href).searchParams.get('thread_ts') : null;
      const root = linkedRoot || (existingPane ? rootOf(existingPane) : null) || selected.ts;
      const originalPath = location.pathname;
      const result = await fetchThread({workspaceId, channelId, messageTs: selected.ts, threadTs: root});
      if (!stillCurrent() || location.pathname !== originalPath) throw Error('対象の表示が切り替わりました。返信したいメッセージから再開してください。');
      const failure = prop(result, 'error');
      if (failure) throw Error(String(failure));
      const context = prop(result, 'context'), messages = prop(context, 'messages');
      if (!context || prop(context, 'workspaceId') !== workspaceId || prop(context, 'channelId') !== channelId || prop(context, 'messageTs') !== selected.ts || !isList(messages) || !messages.some(m => prop(m, 'ts') === selected.ts) || !messages.some(m => prop(m, 'ts') === prop(context, 'threadTs'))) throw Error('対象スレッドの取得結果を確認できません。');
      return context;
    }
    const knownRoot = existingPane ? rootOf(existingPane) : selected.ts;
    if (existingPane && !knownRoot) throw Error("スレッドの親メッセージを確認できません。親メッセージを表示して再度実行してください。");
    const threadTs = knownRoot || selected.ts;
    const reply = row.querySelector('[data-qa="reply_bar"], .c-message__reply_bar, [data-qa="start_thread"], [data-qa="reply_in_thread"]');
    const replyCountText = (reply instanceof HTMLElement ? reply.innerText : '') || '';
    const count = replyCountText.match(/(\d[\d,]*)\s*(?:repl(?:y|ies)|件の返信)/i);
    const expected = count ? Number(count[1].replaceAll(',', '')) + 1 : null;
    if (!existingPane && reply instanceof HTMLElement) reply.click();
    const found = new Map<string, CapturedMessage>([[selected.ts, selected]]);
    let verified = false, reachedTop = false, reachedBottom = false;
    const originalPath = location.pathname;
    for (let step = 0; step < 32; step++) {
      if (!stillCurrent() || location.pathname !== originalPath) throw Error('対象の表示が切り替わりました。返信したいメッセージから再開してください。');
      const pane = existingPane || document.querySelector(paneSelector);
      if (!pane) { if (!reply) break; await delay(180); continue; }
      const paneRoot = rootOf(pane);
      if (!knownRoot) break;
      if (verified && paneRoot !== threadTs) throw Error('読み取り中にスレッドが切り替わりました。対象をもう一度選んでください。');
      if (paneRoot !== threadTs) { await delay(180); continue; }
      verified = true;
      const messages = [...pane.querySelectorAll(rows)].map(read).filter(message => message !== null);
      for (const message of messages) found.set(message.ts, message);
      const scroller = [...pane.querySelectorAll('.c-scrollbar__hider, .c-virtual_list__scroll_container, [data-scrollbar="true"]')].find(el => el.scrollHeight > el.clientHeight);
      if (!scroller) { reachedTop = true; reachedBottom = true; break; }
      if (!reachedTop) { scroller.scrollTop = 0; await delay(180); reachedTop = scroller.scrollTop <= 1; continue; }
      if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2) { reachedBottom = true; break; }
      scroller.scrollTop += Math.max(100, scroller.clientHeight * .75);
      await delay(180);
      if (found.size >= 180) break;
    }
    const messages = [...found.values()].sort((a,b) => a.ts.localeCompare(b.ts));
    const bytes = (message: CapturedMessage) => new TextEncoder().encode(JSON.stringify(message)).length;
    let budget = JSON.stringify(selected).length, byteBudget = bytes(selected);
    const bounded = messages.filter(m => {
      if (m.ts === selected.ts) return true;
      if (m.text.length > 16000) return false;
      const size = JSON.stringify(m).length;
      if (budget + size > 42000 || byteBudget + bytes(m) > 80000) return false;
      byteBudget += bytes(m); budget += size; return true;
    });
    const complete = verified && reachedTop && reachedBottom && expected !== null && found.size === expected && bounded.length === found.size;
    return { workspaceId, workspaceName: workspaceId, channelId, messageTs: selected.ts, threadTs, messages: bounded,
      completeness: complete ? 'complete' : 'partial', note: complete ? `${bounded.length}件を取得しました。添付ファイルの内容は含みません。` : `取得できた${bounded.length}件を使用します。スレッド全件の取得は確認できていません。添付ファイルの内容は含みません。` };
  }
  const selection = (row: Element) => {
    const pane = row.closest(paneSelector);
    return [location.pathname, row.closest('[data-channel-id]')?.getAttribute('data-channel-id'),
      tsOf(row), pane ? rootOf(pane) : null,
      [...row.querySelectorAll('a.c-timestamp[href], a[data-ts][href]')].map(a => a.getAttribute('href'))];
  };
  const identity=(row: Element): ReplyTarget | null=>{
    const workspaceId=location.pathname.split('/')[2],messageTs=tsOf(row);
    if(!messageTs||!read(row)||!/^[A-Z][A-Z0-9]{5,30}$/.test(workspaceId||''))return null;
    const permalink=[...row.querySelectorAll('a.c-timestamp[href], a[data-ts][href]')].map(a=>a.getAttribute('href')).find(h=>h!==null&&/\/archives\/[CDG][A-Z0-9]+\/p\d+/.test(h)&&h.includes('/p'+messageTs.replace('.','')));
    const channelId=row.closest('[data-channel-id]')?.getAttribute('data-channel-id')||permalink?.match(/\/archives\/([CDG][A-Z0-9]+)/)?.[1]||location.pathname.split('/')[3];
    if(typeof channelId!=='string'||!/^[CDG][A-Z0-9]{5,30}$/.test(channelId))return null;
    const pane=row.closest(paneSelector),threadTs=(permalink?new URL(permalink,location.href).searchParams.get('thread_ts'):null)||(pane?rootOf(pane):messageTs);
    return threadTs?{provider:'slack',workspaceId,channelId,threadTs,messageTs}:null;
  };
  const anchor=(row: Element): Element=>{const body=row.querySelector('[data-qa="message-text"], .c-message_kit__text, .p-rich_text_section');return body?.closest('.c-message_kit__blocks')||body?.parentElement||row;};
  // The team the reply binding uses, or null (the save then stays unscoped).
  const knowledgeWorkspace = async (): Promise<string | null> => { const id = location.pathname.split('/')[2]; return id && /^[A-Z][A-Z0-9]{5,30}$/.test(id) ? id : null; };
  globalThis.slackReplyCapture = { rows, read, capture, selection, identity, anchor, knowledgeWorkspace };
})();
