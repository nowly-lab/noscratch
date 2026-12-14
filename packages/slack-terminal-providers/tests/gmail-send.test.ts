import { afterEach, expect, test, vi } from 'vitest';
import { gmailPlugin, gmailProbe, gmailSend } from '../src/gmail.js';

// A happy-dom copy of the Gmail thread view observed on 2026-11-11 (ja UI):
// per-message options button -> portal menu with data-action-type items ->
// inline reply (hidden rm/lts/rt/draft inputs, editor outside the form, .aoO Send).
const thread = 'abcdef1234567890';
const first = 'abcdef1234567891';
const second = 'abcdef1234567892';
const rt = '#thread-a:r6533';
const draft = '#msg-a:r2084';
type Fixture = {
  replyAll?: boolean;
  confirm?: 'undo' | 'row' | 'none';
  doublePaste?: 'always' | 'once' | 'never';
  rm?: string;
  lts?: string;
  account?: string;
  staleUndo?: boolean;
  sendWorks?: boolean;
  menuItems?: string[];
  prefill?: string;
  draft?: string;
};
function setup(fixture: Fixture = {}) {
  const { replyAll = true, confirm = 'undo', doublePaste = 'never', sendWorks = true } = fixture;
  const draftValue = fixture.draft ?? draft;
  vi.stubGlobal('location', new URL('https://mail.google.com/mail/u/0/#inbox/FMfcg'));
  const row = (legacy: string, id: string) =>
    `<div class="adn ads" data-legacy-message-id="${legacy}" data-message-id="${id}"><span class="gD" email="a@example.com">A</span>` +
    `<button class="R1Zuwf" aria-label="リアクションを追加"></button><button class="DILLkc" aria-label="返信"></button>` +
    `<button class="Wsq5Cf" aria-label="その他のメッセージ オプション"></button><div class="a3s">Body ${legacy}</div></div>`;
  document.body.innerHTML =
    `<a aria-label="Google アカウント: Me (${fixture.account ?? 'me@example.com'})"></a>` +
    `<div role="menu" style="display:none"></div>` +
    `<main role="main"><h2 class="hP" data-legacy-thread-id="${thread}" data-thread-perm-id="thread-a:r6533">S</h2>` +
    row(first, '#msg-a:r1111') + row(second, '#msg-a:r2222') + `<table><tr><td class="slot"></td></tr></table></main>` +
    (fixture.staleUndo ? `<div role="alert">メッセージを送信しました <span id="link_undo" param="${rt}">元に戻す</span></div>` : '');
  const clicks = { menu: [] as string[], items: [] as string[], send: 0 };
  let pastes = 0;
  for (const button of document.querySelectorAll<HTMLElement>('.adn button.Wsq5Cf'))
    button.addEventListener('click', () => {
      const adn = button.closest('.adn')!;
      clicks.menu.push(adn.getAttribute('data-legacy-message-id')!);
      const menu = document.createElement('div');
      menu.setAttribute('role', 'menu');
      for (const type of fixture.menuItems ?? (replyAll ? ['94', '24', '25'] : ['94', '25'])) {
        const item = document.createElement('div');
        item.setAttribute('role', 'menuitem');
        item.setAttribute('data-action-type', type);
        item.addEventListener('click', () => {
          clicks.items.push(type);
          menu.remove();
          if (type === '25') return;
          openReply(fixture.rm ?? adn.getAttribute('data-message-id')!);
        });
        menu.append(item);
      }
      document.body.append(menu);
    });
  function openReply(rm: string) {
    const td = document.querySelector('td.slot')!;
    td.className = 'I5 bzE';
    td.innerHTML =
      `<form><input type="hidden" name="rm" value="${rm}"><input type="hidden" name="lts" value="${fixture.lts ?? thread}">` +
      `<input type="hidden" name="rt" value="${rt}"><input type="hidden" name="draft" value="${draftValue}"></form>` +
      `<div role="textbox" g_editable="true" contenteditable="true" aria-label="メッセージ本文"><span contenteditable="false" aria-hidden="true">/ を押して文書作成サポート</span>${fixture.prefill ?? ''}</div>` +
      `<div role="button" class="aoO" aria-label="送信">送信</div>`;
    const editor = td.querySelector<HTMLElement>('[role="textbox"]')!;
    editor.addEventListener('paste', (event) => {
      const text = (event as ClipboardEvent).clipboardData?.getData('text/plain') ?? '';
      const times = doublePaste === 'always' || (doublePaste === 'once' && pastes === 0) ? 2 : 1;
      pastes++;
      for (let i = 0; i < times; i++)
        text.split('\n').forEach((line, index) => {
          if (index) editor.append(document.createElement('br'));
          // Gmail renders a pasted emoji as an image carrying the character.
          for (const part of line.split(/(\p{Extended_Pictographic})/u)) {
            if (!part) continue;
            if (/\p{Extended_Pictographic}/u.test(part)) {
              const img = document.createElement('img');
              img.setAttribute('data-emoji', part);
              img.setAttribute('alt', part);
              editor.append(img);
            } else editor.append(part);
          }
        });
    });
    td.querySelector('.aoO')!.addEventListener('click', () => {
      clicks.send++;
      if (!sendWorks) return;
      const sent = editor.textContent;
      td.innerHTML = '';
      td.className = 'slot';
      if (confirm === 'undo')
        document.body.insertAdjacentHTML('beforeend', `<div role="alert">メッセージを送信しました <span id="link_undo" param="${rt}">元に戻す</span></div>`);
      if (confirm === 'row')
        document.querySelector('[role="main"]')!.insertAdjacentHTML('beforeend', `<div class="adn" data-message-id="${draftValue}"><div class="a3s">${sent}</div></div>`);
    });
  }
  return { clicks, editorText: () => document.querySelector<HTMLElement>('[role="main"] [role="textbox"]')?.textContent ?? null };
}
const timing = { menuMs: 200, editorMs: 200, settleMs: 5, confirmMs: 200 };
async function boundTo(messageId: string) {
  return gmailProbe({ conversationId: thread, threadId: thread, messageId });
}
const text = '承知しました。\n明日までに送ります 🙏';
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

test('reply-all is opened for the bound message and Send is pressed once', async () => {
  const h = setup();
  const target = await boundTo(first);
  let sentText = '';
  document.addEventListener('click', (event) => {
    if ((event.target as Element).matches?.('.aoO'))
      sentText = [...(document.querySelector('[role="main"] [role="textbox"]')?.childNodes ?? [])]
        .map((node) => (node instanceof Element ? (node.getAttribute('contenteditable') === 'false' ? '' : node.getAttribute('data-emoji') ?? node.textContent) : node.textContent))
        .join('');
  }, true);
  expect(await gmailSend({ target, text }, timing)).toEqual({ messageId: 'msg-a:r2084' });
  expect(h.clicks.menu).toEqual([first]);
  expect(h.clicks.items).toEqual(['24']);
  expect(h.clicks.send).toBe(1);
  expect(sentText.replace(/\s+/g, '')).toBe(text.replace(/\s+/g, ''));
});

test('falls back to Reply when Reply all is absent', async () => {
  const h = setup({ replyAll: false });
  await gmailSend({ target: await boundTo(second), text }, timing);
  expect(h.clicks.menu).toEqual([second]);
  expect(h.clicks.items).toEqual(['94']);
  expect(h.clicks.send).toBe(1);
});

test('an open reply in the thread is never touched', async () => {
  const h = setup();
  const target = await boundTo(first);
  document.querySelector('td.slot')!.innerHTML = '<form><input type="hidden" name="rm" value="#msg-a:r2222"></form><div role="textbox" g_editable="true" contenteditable="true">書きかけ</div>';
  await expect(gmailSend({ target, text }, timing)).rejects.toThrow('CAPABILITY_UNAVAILABLE');
  expect(h.clicks.menu).toEqual([]);
  expect(h.clicks.send).toBe(0);
  expect(h.editorText()).toBe('書きかけ');
});

test('a reply form for another message is refused before Send', async () => {
  for (const wrong of [{ rm: '#msg-a:r2222' }, { lts: 'ffffffffffffffff' }]) {
    const h = setup(wrong);
    await expect(gmailSend({ target: await boundTo(first), text }, timing)).rejects.toThrow('TARGET_MISMATCH');
    expect(h.clicks.send).toBe(0);
    expect(document.querySelector('[role="main"] input[name="rm"]')).not.toBeNull();
  }
});

test('account switch is refused', async () => {
  setup();
  const target = await boundTo(first);
  const h = setup({ account: 'other@example.com' });
  await expect(gmailSend({ target, text }, timing)).rejects.toThrow('TARGET_MISMATCH');
  expect(h.clicks.menu).toEqual([]);
  expect(h.clicks.send).toBe(0);
});

test('text that does not land exactly is not sent', async () => {
  const h = setup({ doublePaste: 'always' });
  await expect(gmailSend({ target: await boundTo(first), text }, timing)).rejects.toThrow('CAPABILITY_UNAVAILABLE');
  expect(h.clicks.send).toBe(0);
  expect(document.querySelector('[role="main"] input[name="rm"]')).not.toBeNull();
});

test('a paste that duplicated once is retried and sent', async () => {
  const h = setup({ doublePaste: 'once' });
  expect(await gmailSend({ target: await boundTo(first), text }, timing)).toEqual({ messageId: 'msg-a:r2084' });
  expect(h.clicks.send).toBe(1);
});

test('no confirmation after Send is OUTCOME_UNKNOWN', async () => {
  const h = setup({ confirm: 'none' });
  await expect(gmailSend({ target: await boundTo(first), text }, timing)).rejects.toThrow('OUTCOME_UNKNOWN');
  expect(h.clicks.send).toBe(1);
});

test('a new sent row also confirms', async () => {
  const h = setup({ confirm: 'row' });
  expect(await gmailSend({ target: await boundTo(first), text }, timing)).toEqual({ messageId: 'msg-a:r2084' });
  expect(h.clicks.send).toBe(1);
});

test('plugin exposes gmail__send_message', () => {
  expect(gmailPlugin.tools.map((tool) => tool.name)).toEqual(['inspect_context', 'read_messages', 'send_message']);
});

test('an undo notice left from an earlier send never confirms a Send that did nothing', async () => {
  const h = setup({ staleUndo: true, sendWorks: false });
  await expect(gmailSend({ target: await boundTo(first), text }, timing)).rejects.toThrow('OUTCOME_UNKNOWN');
  expect(h.clicks.send).toBe(1);
});

test('a real send still confirms while an earlier undo notice is showing', async () => {
  const h = setup({ staleUndo: true, confirm: 'row' });
  expect(await gmailSend({ target: await boundTo(first), text }, timing)).toEqual({ messageId: 'msg-a:r2084' });
  expect(h.clicks.send).toBe(1);
});

test('steps before Send that cannot be verified never press Send', async () => {
  // Each case names the clicks that happened, so a stop at an earlier step fails it.
  const cases: [Fixture, (() => void) | null, string[], string[]][] = [
    [{ menuItems: ['25'] }, null, [first], []],
    [{ prefill: '署名' }, null, [first], ['24']],
    [{ draft: 'not-a-draft' }, null, [first], ['24']],
    [{}, () => document.querySelectorAll('.adn button.Wsq5Cf')[0]!.insertAdjacentHTML('afterend', '<button class="Wsq5Cf"></button>'), [], []],
    [{}, () => document.body.insertAdjacentHTML('beforeend', '<div role="menu"><div role="menuitem" data-action-type="94"></div></div>'), [], []],
  ];
  for (const [fixture, mutate, menu, items] of cases) {
    const h = setup(fixture);
    const target = await boundTo(first);
    mutate?.();
    await expect(gmailSend({ target, text }, timing)).rejects.toThrow('CAPABILITY_UNAVAILABLE');
    expect([h.clicks.menu, h.clicks.items, h.clicks.send]).toEqual([menu, items, 0]);
    if (fixture.prefill) expect(h.editorText()).toContain('署名');
  }
});

test('a navigation between paste and Send is refused', async () => {
  const h = setup();
  const target = await boundTo(first);
  const editorPaste = () => vi.stubGlobal('location', new URL('https://mail.google.com/mail/u/0/#inbox/OTHER'));
  document.addEventListener('paste', editorPaste, true);
  await expect(gmailSend({ target, text }, timing)).rejects.toThrow('TARGET_MISMATCH');
  document.removeEventListener('paste', editorPaste, true);
  expect(h.clicks.send).toBe(0);
});

test('pre-click steps share one deadline so Send is never pressed late', async () => {
  const h = setup();
  const target = await boundTo(first);
  await expect(gmailSend({ target, text }, { ...timing, settleMs: 60, preClickMs: 50 })).rejects.toThrow('CAPABILITY_UNAVAILABLE');
  expect(h.clicks.send).toBe(0);
});

test('Send is never pressed after the request deadline the app waits for', async () => {
  const h = setup();
  const target = await boundTo(first);
  await expect(gmailSend({ target, text }, { ...timing, settleMs: 30, deadline: Date.now() + 40 })).rejects.toThrow('CAPABILITY_UNAVAILABLE');
  expect(h.clicks.send).toBe(0);
  const ok = setup();
  expect(await gmailSend({ target: await boundTo(first), text }, { ...timing, deadline: Date.now() + 60000 })).toEqual({ messageId: 'msg-a:r2084' });
  expect(ok.clicks.send).toBe(1);
});

test('the registry hands the request deadline to the Gmail send tool', async () => {
  const { execute } = await import('../src/browser-entry.js');
  const h = setup();
  const target = await boundTo(first);
  await expect(execute({ tool: 'gmail__send_message', arguments: { target, text }, expiresAt: Date.now() - 1 })).rejects.toThrow('CAPABILITY_UNAVAILABLE');
  expect(h.clicks.send).toBe(0);
});

test('the same undo notice as before the click never confirms, even once the reply closes', async () => {
  const h = setup({ staleUndo: true, confirm: 'none' });
  await expect(gmailSend({ target: await boundTo(first), text }, timing)).rejects.toThrow('OUTCOME_UNKNOWN');
  expect(h.clicks.send).toBe(1);
  expect(document.querySelector('[role="main"] input[name="rm"]')).toBeNull();
});
