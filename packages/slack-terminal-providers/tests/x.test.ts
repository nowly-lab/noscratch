import { afterEach, expect, test, vi } from 'vitest';
import { xIntentUrl, xOpenComposer, xOpenQuoteDialog, xPlugin, xProbe, xRead } from '../src/x.js';

const post = (id: string, handle: string, text: string, extra = '') =>
  `<article data-testid="tweet"><div data-testid="User-Name"><a href="/${handle}">${handle}</a><a role="link" href="/${handle}/status/${id}"><time datetime="2026-11-08T00:00:${id.slice(-2).padStart(2, '0')}.000Z"></time></a></div><div data-testid="tweetText">${text}</div>${extra}<div role="group"></div></article>`;
const profile = (handle: string) => `<nav><a data-testid="AppTabBar_Profile_Link" href="/${handle}"></a></nav>`;
function detailPage() {
  vi.stubGlobal('location', new URL('https://x.com/other_user/status/1234567890123456789012345'));
  document.body.innerHTML =
    profile('Haru_Design') +
    post('1234567890123456789012345', 'other_user', '選んだポスト') +
    post('124', 'third', '返信その1');
}
const reply_target = (id: string) => ({ provider: 'x' as const, workspaceId: 'XA' + 'A'.repeat(24), accountId: 'haru_design', conversationId: id, threadId: 'reply', messageId: id });
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

test('X probe binds handle, post id and mode; refuses account switch and missing post', async () => {
  detailPage();
  const id = '1234567890123456789012345';
  const target = await xProbe({ conversationId: id, threadId: 'quote', messageId: id });
  expect(target).toMatchObject({ provider: 'x', accountId: 'haru_design', conversationId: id, threadId: 'quote', messageId: id });
  expect(target.workspaceId).toMatch(/^XA[A-F0-9]{24}$/);
  await expect(xProbe({ conversationId: id, threadId: 'repost', messageId: id })).rejects.toThrow('TARGET_MISMATCH');
  await expect(xProbe({ conversationId: '999', threadId: 'reply', messageId: '999' })).rejects.toThrow('TARGET_MISMATCH');
  await expect(xProbe({ conversationId: id, threadId: 'reply', messageId: '124' })).rejects.toThrow('TARGET_MISMATCH');
  document.querySelector('[data-testid="AppTabBar_Profile_Link"]')?.remove();
  await expect(xProbe({ conversationId: id, threadId: 'reply', messageId: id })).rejects.toThrow('TARGET_MISMATCH');
});

test('X probe binds the home composer for a new post only on /home', async () => {
  vi.stubGlobal('location', new URL('https://x.com/home'));
  document.body.innerHTML = profile('haru') + '<div data-testid="tweetTextarea_0">メモ</div>';
  const target = await xProbe({ conversationId: 'home', threadId: 'post', messageId: 'home' });
  expect(target).toMatchObject({ provider: 'x', accountId: 'haru', conversationId: 'home', threadId: 'post' });
  await expect(xProbe({ conversationId: 'home', threadId: 'reply', messageId: 'home' })).rejects.toThrow('TARGET_MISMATCH');
  vi.stubGlobal('location', new URL('https://x.com/explore'));
  await expect(xProbe({ conversationId: 'home', threadId: 'post', messageId: 'home' })).rejects.toThrow('TARGET_MISMATCH');
});

test('X quoted card inside a post does not count as the post itself', async () => {
  vi.stubGlobal('location', new URL('https://x.com/home'));
  document.body.innerHTML =
    profile('haru') +
    post('500', 'author', '引用している', '<div role="link"><a href="/q/status/999"><time></time></a><div data-testid="tweetText">引用元</div></div>');
  await expect(xProbe({ conversationId: '999', threadId: 'reply', messageId: '999' })).rejects.toThrow('TARGET_MISMATCH');
  const value = await xRead({ target: await xProbe({ conversationId: '500', threadId: 'reply', messageId: '500' }), limit: 100 });
  expect(value.messages.map((m) => m.ts)).toEqual(['500']);
});

test('X read returns selected post first, partial, and refuses post mode', async () => {
  detailPage();
  const id = '1234567890123456789012345';
  const replyTarget = await xProbe({ conversationId: '124', threadId: 'reply', messageId: '124' });
  const value = await xRead({ target: replyTarget, limit: 100 });
  expect(value.messages[0]).toEqual({ ts: '124', text: '返信その1', user: 'third' });
  expect(value.messages[1]).toEqual({ ts: id, text: '選んだポスト', user: 'other_user' });
  expect(value).toMatchObject({ completeness: 'partial', has_more: false, attachments: 'unsupported' });
  vi.stubGlobal('location', new URL('https://x.com/home'));
  document.body.innerHTML = profile('Haru_Design') + '<div data-testid="tweetTextarea_0"></div>';
  const home = await xProbe({ conversationId: 'home', threadId: 'post', messageId: 'home' });
  await expect(xRead({ target: home, limit: 100 })).rejects.toThrow('CAPABILITY_UNAVAILABLE');
});

test('X open_composer builds only official intent URLs per mode and never fetches', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  detailPage();
  const id = '1234567890123456789012345';
  const reply = await xOpenComposer({ target: await xProbe({ conversationId: id, threadId: 'reply', messageId: id }), text: 'あ' });
  expect('intentUrl' in reply && reply.intentUrl).toBe(`https://x.com/intent/post?text=%E3%81%82&in_reply_to=${id}`);
  expect(() => xIntentUrl({ ...reply_target(id), threadId: 'quote' }, 'あ')).toThrow('CAPABILITY_UNAVAILABLE');
  vi.stubGlobal('location', new URL('https://x.com/home'));
  document.body.innerHTML = profile('Haru_Design') + '<div data-testid="tweetTextarea_0"></div>';
  const fresh = await xOpenComposer({ target: await xProbe({ conversationId: 'home', threadId: 'post', messageId: 'home' }), text: 'あ' });
  expect('intentUrl' in fresh && fresh.intentUrl).toBe('https://x.com/intent/post?text=%E3%81%82');
  expect(fetch).not.toHaveBeenCalled();
});

test('X text keeps symbols, newlines and emoji', async () => {
  detailPage();
  const id = '1234567890123456789012345';
  const target = await xProbe({ conversationId: id, threadId: 'reply', messageId: id });
  const text = 'a&b #tag\n改行😀';
  expect(new URL(xIntentUrl(target, text)).searchParams.get('text')).toBe(text);
});

test('X text over 4000 chars is rejected and the composer refuses a changed account', async () => {
  detailPage();
  const id = '1234567890123456789012345';
  const target = await xProbe({ conversationId: id, threadId: 'reply', messageId: id });
  await expect(xOpenComposer({ target, text: 'あ'.repeat(4001) })).rejects.toThrow();
  expect(() => xIntentUrl(target, 'あ'.repeat(4001))).toThrow();
  document.querySelector('[data-testid="AppTabBar_Profile_Link"]')?.setAttribute('href', '/someone_else');
  await expect(xOpenComposer({ target, text: 'あ' })).rejects.toThrow('TARGET_MISMATCH');
});

test('X plugin exposes inspect_context, read_posts and open_composer only', () => {
  expect(xPlugin.name).toBe('x');
  expect(xPlugin.tools.map((t) => t.name)).toEqual(['inspect_context', 'read_posts', 'open_composer']);
});

// A stand-in for X's quote flow: repost button -> menu with 「引用する」 -> dialog editor that accepts paste.
function quoteFlow({ duplicateFirstPaste = false, noMenu = false, cardHandle = '', cardText = '', cardTime = '', onDialog = (_editor: HTMLElement) => {} } = {}) {
  const clicked: string[] = [];
  for (const button of document.querySelectorAll('article[data-testid="tweet"] [role="group"]')) {
    const repost = document.createElement('button');
    repost.setAttribute('data-testid', 'retweet');
    repost.addEventListener('click', () => {
      clicked.push(repost.closest('article')?.querySelector('a[href*="/status/"]')?.getAttribute('href') ?? '');
      if (noMenu) return;
      document.body.insertAdjacentHTML('beforeend', '<div role="menu"><div role="menuitem" data-testid="retweetConfirm">リポスト</div><a role="menuitem" href="/compose/post">引用する</a></div>');
      document.querySelector('[role="menu"] a')?.addEventListener('click', event => {
        event.preventDefault();
        document.querySelector('[role="menu"]')?.remove();
        const source = repost.closest('article');
        const author = source?.querySelector('[data-testid="User-Name"] a')?.getAttribute('href')?.slice(1) ?? '';
        const time = source?.querySelector('time')?.getAttribute('datetime') ?? '';
        const text = source?.querySelector('[data-testid="tweetText"]')?.textContent ?? '';
        document.body.insertAdjacentHTML('beforeend', `<div role="dialog"><div data-testid="tweetTextarea_0" contenteditable="true"></div><div data-testid="attachments"><div data-testid="User-Name"><span>表示名</span><span>@${cardHandle || author}</span><time datetime="${cardTime || time}"></time></div><div data-testid="tweetText">${cardText || text}</div><div data-testid="nestedQuotePreview"><div data-testid="User-Name"><span>@nested</span><time datetime="2000-01-01T00:00:00.000Z"></time></div><div data-testid="tweetText">入れ子</div></div></div></div>`);
        const editor = document.querySelector<HTMLElement>('[role="dialog"] [data-testid="tweetTextarea_0"]')!;
        onDialog(editor);
        let pastes = 0;
        editor.addEventListener('paste', event => {
          const text = (event as ClipboardEvent).clipboardData?.getData('text/plain') ?? '';
          editor.textContent = (editor.textContent ?? '') + (duplicateFirstPaste && pastes === 0 ? text + text : text);
          pastes++;
        });
      });
    });
    button.append(repost);
  }
  return clicked;
}

test('X quote opens the quote dialog of the bound post and pastes the text without fetching', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  detailPage();
  const id = '1234567890123456789012345';
  const clicked = quoteFlow();
  const target = await xProbe({ conversationId: id, threadId: 'quote', messageId: id });
  expect(await xOpenComposer({ target, text: 'a&b #tag\n2行目😀' })).toEqual({ dialog: 'quote', inserted: true });
  expect(clicked).toEqual([`/other_user/status/${id}`]);
  expect(document.querySelector<HTMLElement>('[role="dialog"] [data-testid="tweetTextarea_0"]')?.textContent).toBe('a&b #tag\n2行目😀');
  expect(fetch).not.toHaveBeenCalled();
});

test('X quote retries once when the editor duplicates text and fails when the menu never appears', async () => {
  detailPage();
  const id = '1234567890123456789012345';
  quoteFlow({ duplicateFirstPaste: true });
  const target = await xProbe({ conversationId: id, threadId: 'quote', messageId: id });
  expect(await xOpenQuoteDialog(target, 'あ', { timeoutMs: 300, settleMs: 0 })).toEqual({ dialog: 'quote', inserted: true });
  expect(document.querySelector<HTMLElement>('[role="dialog"] [data-testid="tweetTextarea_0"]')?.textContent).toBe('あ');
  document.body.innerHTML = '';
  detailPage();
  quoteFlow({ noMenu: true });
  await expect(xOpenQuoteDialog(target, 'あ', { timeoutMs: 300, settleMs: 0 })).rejects.toThrow('CAPABILITY_UNAVAILABLE');
});

test('X quote refuses when a menu or dialog is already open and never touches it', async () => {
  detailPage();
  const id = '1234567890123456789012345';
  const clicked = quoteFlow();
  const target = await xProbe({ conversationId: id, threadId: 'quote', messageId: id });
  document.body.insertAdjacentHTML('beforeend', '<div role="dialog"><div data-testid="tweetTextarea_0" contenteditable="true">書きかけの下書き</div></div>');
  await expect(xOpenQuoteDialog(target, 'あ', { timeoutMs: 300, settleMs: 0 })).rejects.toThrow('CAPABILITY_UNAVAILABLE');
  expect(document.querySelector('[role="dialog"] [data-testid="tweetTextarea_0"]')?.textContent).toBe('書きかけの下書き');
  expect(clicked).toEqual([]);
});

test('X quote refuses a dialog whose card shows another author', async () => {
  detailPage();
  const id = '1234567890123456789012345';
  quoteFlow({ cardHandle: 'someone_else' });
  const target = await xProbe({ conversationId: id, threadId: 'quote', messageId: id });
  await expect(xOpenQuoteDialog(target, 'あ', { timeoutMs: 300, settleMs: 0 })).rejects.toThrow('TARGET_MISMATCH');
  expect(document.querySelector('[role="dialog"] [data-testid="tweetTextarea_0"]')?.textContent).toBe('');
});

test('X quote stops when the signed-in account changes while the dialog opens', async () => {
  detailPage();
  const id = '1234567890123456789012345';
  quoteFlow({ onDialog: () => document.querySelector('[data-testid="AppTabBar_Profile_Link"]')?.setAttribute('href', '/different') });
  const target = await xProbe({ conversationId: id, threadId: 'quote', messageId: id });
  await expect(xOpenQuoteDialog(target, 'あ', { timeoutMs: 300, settleMs: 0 })).rejects.toThrow('TARGET_MISMATCH');
  expect(document.querySelector('[role="dialog"] [data-testid="tweetTextarea_0"]')?.textContent).toBe('');
});

test('X quote never clears text the user typed into the new dialog', async () => {
  detailPage();
  const id = '1234567890123456789012345';
  quoteFlow({ onDialog: editor => { editor.textContent = '自分で書いた'; } });
  const target = await xProbe({ conversationId: id, threadId: 'quote', messageId: id });
  await expect(xOpenQuoteDialog(target, 'あ', { timeoutMs: 300, settleMs: 0 })).rejects.toThrow('CAPABILITY_UNAVAILABLE');
  expect(document.querySelector('[role="dialog"] [data-testid="tweetTextarea_0"]')?.textContent).toBe('自分で書いた');
});

test('X quote requires the card to be exactly the bound post', async () => {
  const id = '1234567890123456789012345';
  for (const option of [{ cardHandle: 'other_user2' }, { cardText: '同じ作者の別のポスト' }, { cardTime: '2026-01-01T00:00:00.000Z' }]) {
    document.body.innerHTML = '';
    detailPage();
    quoteFlow(option);
    const target = await xProbe({ conversationId: id, threadId: 'quote', messageId: id });
    await expect(xOpenQuoteDialog(target, 'あ', { timeoutMs: 300, settleMs: 0 }), JSON.stringify(option)).rejects.toThrow('TARGET_MISMATCH');
    expect(document.querySelector('[role="dialog"] [data-testid="tweetTextarea_0"]')?.textContent).toBe('');
  }
});

test('X quote stops when the card changes while the editor settles', async () => {
  detailPage();
  const id = '1234567890123456789012345';
  quoteFlow({ onDialog: () => setTimeout(() => { const text = document.querySelector('[data-testid="attachments"] > [data-testid="tweetText"]'); if (text) text.textContent = '差し替わった'; }, 5) });
  const target = await xProbe({ conversationId: id, threadId: 'quote', messageId: id });
  await expect(xOpenQuoteDialog(target, 'あ', { timeoutMs: 300, settleMs: 20 })).rejects.toThrow('TARGET_MISMATCH');
  expect(document.querySelector('[role="dialog"] [data-testid="tweetTextarea_0"]')?.textContent).toBe('');
});
