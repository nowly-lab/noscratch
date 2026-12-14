import { afterEach, expect, test, vi } from 'vitest';
import { teamsPlugin, teamsProbe, teamsRead, teamsSend } from '../src/teams.js';

// A happy-dom copy of teams.live.com/v2 observed on 2026-11-11: the open chat's
// id is on the Send button (data-track-thread-id) and on the selected left-rail
// item; the account MRI is in the me-control avatar URL; a sent message first
// shows a client id and then the 13-digit server id.
const chat = '19:abcdef0123456789@thread.v2';
const mri = '8:live:.cid.0123456789abcdef';
const older = '1794398500000';
const picked = '1794398590778';
type Fixture = { editorClears?: boolean; lazyToolbar?: boolean; serverAge?: number; serverId?: 'soon' | 'never'; doublePaste?: 'always' | 'once' | 'never'; prefill?: string; account?: string; switchOnPaste?: boolean;
  remountOld?: boolean; attachment?: 'before' | 'onPaste'; duplicateRail?: boolean; railSwitchOnPaste?: boolean; accountSwitchOnPaste?: boolean; oldText?: string };
function setup(fixture: Fixture = {}) {
  const { serverId = 'soon', doublePaste = 'never' } = fixture;
  vi.stubGlobal('location', new URL('https://teams.live.com/v2/'));
  const message = (mid: string, author: string, text: string) =>
    `<div data-tid="chat-pane-item"><span data-tid="message-author-name" id="author-${mid}">${author}</span><time datetime="2026-11-11T12:00:00.000Z"></time>` +
    `<div data-tid="chat-pane-message" role="group" data-mid="${mid}" id="message-body-${mid}"><div id="content-${mid}">${text}</div></div></div>`;
  const names = (id: string) => `{&quot;observed&quot;:{&quot;names&quot;:[&quot;${id}&quot;,&quot;LeftRailSelectedItem&quot;]}}`;
  document.body.innerHTML =
    `<button data-tid="me-control-avatar-trigger" aria-label="プロフィール"><span data-tid="me-control-avatar"><img src="https://teams.live.com/api/mt/beta/users/${encodeURIComponent(fixture.account ?? mri)}/profilepicturev2?displayname=M"></span></button>` +
    `<div role="tree"><div role="treeitem" data-item-type="chat" tabindex="-1" data-tabster="{&quot;observed&quot;:{&quot;names&quot;:[&quot;19:other@thread.v2&quot;]}}"></div>` +
    `<div role="treeitem" data-item-type="chat" tabindex="0" data-tabster="${names(chat)}"></div>` +
    (fixture.duplicateRail ? `<div role="treeitem" data-item-type="chat" tabindex="-1" data-tabster="${names(chat)}"></div>` : '') + `</div>` +
    `<div data-tid="message-pane-layout"><div data-tid="message-pane-list-runway">${message(older, 'B', fixture.oldText ?? '前のメッセージ')}${message(picked, 'A', '選んだメッセージ')}</div>` +
    `<div data-tid="chat-pane-compose-message-footer"><div data-tid="ckeditor" role="textbox" contenteditable="true" aria-label="メッセージを入力">` +
    (fixture.prefill ? `<p>${fixture.prefill}</p>` : `<p class="ck-placeholder" data-placeholder="メッセージを入力"><br data-cke-filler="true"></p>`) +
    `</div><button data-tid="sendMessageCommands-FilePicker"><img alt=""></button>` +
    (fixture.attachment === 'before' ? `<div data-tid="file-attachment-card">report.pdf</div>` : '') +
    `<button name="send" data-tid="sendMessageCommands-send" data-track-thread-id="${chat}" aria-label="送信"></button></div></div>`;
  const editor = document.querySelector<HTMLElement>('[data-tid="ckeditor"]')!;
  const send = document.querySelector<HTMLElement>('button[name="send"]')!;
  const clicks = { send: 0, id: '' };
  let pastes = 0;
  editor.addEventListener('paste', (event) => {
    const text = (event as ClipboardEvent).clipboardData?.getData('text/plain') ?? '';
    const times = doublePaste === 'always' || (doublePaste === 'once' && pastes === 0) ? 2 : 1;
    pastes++;
    editor.querySelector('.ck-placeholder')?.remove();
    // CKEditor turns URLs into links.
    for (let i = 0; i < times; i++) for (const line of text.split('\n')) editor.insertAdjacentHTML('beforeend', `<p>${line.replace(/https?:\/\/\S+/g, (url) => `<a href="${url}">${url}</a>`)}</p>`);
    // Teams mounts its formatting toolbar the first time the editor is used.
    if (fixture.lazyToolbar && !document.querySelector('[data-tid="simplified-formatting-toolbar"]')) editor.insertAdjacentHTML('beforebegin', '<div data-tid="simplified-formatting-toolbar"><div role="toolbar"></div></div>');
    send.setAttribute('data-tid', 'newMessageCommands-send');
    if (fixture.switchOnPaste) send.setAttribute('data-track-thread-id', '19:other@thread.v2');
    if (fixture.railSwitchOnPaste) document.querySelector('[role="treeitem"][tabindex="0"]')!.setAttribute('data-tabster', names('19:other@thread.v2').replace(/&quot;/g, '"'));
    if (fixture.accountSwitchOnPaste) document.querySelector('[data-tid="me-control-avatar"] img')!.setAttribute('src', 'https://teams.live.com/api/mt/beta/users/8%3Alive%3A.cid.ffff/profilepicturev2');
    if (fixture.attachment === 'onPaste') send.insertAdjacentHTML('beforebegin', '<div data-tid="file-attachment-card">photo.png</div>');
  });
  // CKEditor ignores document.execCommand; it deletes through beforeinput.
  if (fixture.editorClears !== false)
    editor.addEventListener('beforeinput', (event) => {
      if ((event as InputEvent).inputType !== 'deleteContentBackward') return;
      event.preventDefault();
      editor.innerHTML = '<p class="ck-placeholder" data-placeholder="メッセージを入力"><br data-cke-filler="true"></p>';
    });
  send.addEventListener('click', () => {
    clicks.send++;
    const text = [...editor.querySelectorAll('p')].map((p) => p.textContent).join('\n');
    editor.innerHTML = `<p class="ck-placeholder" data-placeholder="メッセージを入力"><br data-cke-filler="true"></p>`;
    send.setAttribute('data-tid', 'sendMessageCommands-send');
    const runway = document.querySelector('[data-tid="message-pane-list-runway"]')!;
    runway.insertAdjacentHTML('beforeend', message('1326008426208636414', 'Me', text.replace(/\n/g, '<br>')));
    const sent = runway.querySelector<HTMLElement>('[data-mid="1326008426208636414"]')!;
    // Teams virtualizes the list: an old message may be redrawn as a new element.
    if (fixture.remountOld) {
      const old = runway.querySelector(`[data-mid="${older}"]`)!.closest('[data-tid="chat-pane-item"]')!;
      const copy = old.cloneNode(true) as Element;
      old.remove();
      runway.append(copy);
      sent.remove();
      return;
    }
    // Server ids are epoch milliseconds, assigned once Teams accepted the message.
    const server = String(Date.now() + 5 - (fixture.serverAge ?? 0));
    clicks.id = server;
    if (serverId === 'soon')
      setTimeout(() => {
        sent.setAttribute('data-mid', server);
        sent.id = `message-body-${server}`;
        sent.querySelector('[id^="content-"]')!.id = `content-${server}`;
      }, 20);
  });
  return { clicks, editor };
}
const selection = { conversationId: chat, threadId: chat, messageId: picked };
const timing = { settleMs: 5, confirmMs: 300 };
const text = '了解です。\n明日送ります 🙏';
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

test('probe binds the open chat, account and visible message', async () => {
  setup();
  const target = await teamsProbe(selection);
  expect(target).toMatchObject({ provider: 'teams', accountId: mri, conversationId: chat, threadId: chat, messageId: picked });
  expect(target.workspaceId).toMatch(/^TM[A-F0-9]{24}$/);
  await expect(teamsProbe({ ...selection, messageId: '1794398000001' })).rejects.toThrow('TARGET_MISMATCH');
  await expect(teamsProbe({ ...selection, threadId: '19:other@thread.v2' })).rejects.toThrow('TARGET_MISMATCH');
  document.querySelector('button[name="send"]')!.setAttribute('data-track-thread-id', '19:other@thread.v2');
  await expect(teamsProbe(selection)).rejects.toThrow('TARGET_MISMATCH');
});

test('read returns visible messages with the selected one first', async () => {
  setup();
  const target = await teamsProbe(selection);
  const out = await teamsRead({ target, limit: 100 });
  expect(out.messages.map((m) => [m.ts, m.user, m.text])).toEqual([[picked, 'A', '選んだメッセージ'], [older, 'B', '前のメッセージ']]);
  expect(out).toMatchObject({ completeness: 'partial', attachments: 'unsupported', has_more: false });
  setup({ account: '8:live:.cid.ffff' });
  await expect(teamsRead({ target, limit: 100 })).rejects.toThrow('TARGET_MISMATCH');
});

test('a plain message is pasted and Send is pressed once', async () => {
  const h = setup();
  const target = await teamsProbe(selection);
  expect(await teamsSend({ target, text }, timing)).toEqual({ messageId: h.clicks.id });
  expect(h.clicks.send).toBe(1);
  expect(document.querySelector(`#content-${h.clicks.id}`)?.textContent?.replace(/\s+/g, '')).toBe(text.replace(/\s+/g, ''));
});

test('a draft in the box is never touched', async () => {
  const h = setup({ prefill: '書きかけ' });
  const target = await teamsProbe(selection);
  await expect(teamsSend({ target, text }, timing)).rejects.toThrow('CAPABILITY_UNAVAILABLE');
  expect(h.clicks.send).toBe(0);
  expect(h.editor.textContent).toBe('書きかけ');
});

test('switching chats before Send is refused', async () => {
  const h = setup({ switchOnPaste: true });
  const target = await teamsProbe(selection);
  await expect(teamsSend({ target, text }, timing)).rejects.toThrow('TARGET_MISMATCH');
  expect(h.clicks.send).toBe(0);
});

test('text that does not land exactly is not sent', async () => {
  const h = setup({ doublePaste: 'always' });
  await expect(teamsSend({ target: await teamsProbe(selection), text }, timing)).rejects.toThrow('CAPABILITY_UNAVAILABLE');
  expect(h.clicks.send).toBe(0);
  // The retry clears only through the editor (CKEditor sends its own model).
  const retry = setup({ doublePaste: 'once' });
  expect(await teamsSend({ target: await teamsProbe(selection), text }, timing)).toEqual({ messageId: retry.clicks.id });
  expect(retry.clicks.send).toBe(1);
  const noEditorClear = setup({ doublePaste: 'once', editorClears: false });
  await expect(teamsSend({ target: await teamsProbe(selection), text }, timing)).rejects.toThrow('CAPABILITY_UNAVAILABLE');
  expect(noEditorClear.clicks.send).toBe(0);
});

test('no server id within the window is OUTCOME_UNKNOWN', async () => {
  const h = setup({ serverId: 'never' });
  await expect(teamsSend({ target: await teamsProbe(selection), text }, timing)).rejects.toThrow('OUTCOME_UNKNOWN');
  expect(h.clicks.send).toBe(1);
});

test('Send is never pressed after the request deadline', async () => {
  const h = setup();
  const target = await teamsProbe(selection);
  await expect(teamsSend({ target, text }, { ...timing, settleMs: 30, deadline: Date.now() + 1020 })).rejects.toThrow('CAPABILITY_UNAVAILABLE');
  expect(h.clicks.send).toBe(0);
});

test('plugin exposes the three Teams tools', () => {
  expect(teamsPlugin.name).toBe('teams');
  expect(teamsPlugin.urlPatterns).toEqual(['https://teams.live.com/*']);
  expect(teamsPlugin.tools.map((tool) => tool.name)).toEqual(['inspect_context', 'read_messages', 'send_message']);
});

test('an old message redrawn after Send never confirms it', async () => {
  const h = setup({ remountOld: true, oldText: text.replace('\n', '<br>') });
  await expect(teamsSend({ target: await teamsProbe(selection), text }, timing)).rejects.toThrow('OUTCOME_UNKNOWN');
  expect(h.clicks.send).toBe(1);
});

test('a pending attachment or image is never sent with the approved text', async () => {
  for (const fixture of [{ attachment: 'before' }, { attachment: 'onPaste' }, { prefill: '<img src="x.png">' }] as Fixture[]) {
    const h = setup(fixture);
    await expect(teamsSend({ target: await teamsProbe(selection), text }, timing)).rejects.toThrow('CAPABILITY_UNAVAILABLE');
    expect(h.clicks.send).toBe(0);
  }
});

test('a switch of account or of the left rail alone stops before Send', async () => {
  for (const fixture of [{ railSwitchOnPaste: true }, { accountSwitchOnPaste: true }] as Fixture[]) {
    const h = setup(fixture);
    const target = await teamsProbe(selection);
    await expect(teamsSend({ target, text }, timing)).rejects.toThrow('TARGET_MISMATCH');
    expect(h.clicks.send).toBe(0);
  }
});

test('a chat listed twice in the left rail still binds', async () => {
  setup({ duplicateRail: true });
  expect((await teamsProbe(selection)).conversationId).toBe(chat);
});

test('two editors or two Send buttons are refused', async () => {
  for (const extra of ['<div data-tid="ckeditor" role="textbox" contenteditable="true"></div>', `<button name="send" data-track-thread-id="${chat}"></button>`]) {
    const h = setup();
    const target = await teamsProbe(selection);
    document.querySelector('[data-tid="chat-pane-compose-message-footer"]')!.insertAdjacentHTML('beforeend', extra);
    await expect(teamsSend({ target, text }, timing)).rejects.toThrow(/CAPABILITY_UNAVAILABLE|TARGET_MISMATCH/);
    expect(h.clicks.send).toBe(0);
  }
});

test('a paste that cannot be verified is removed again when the editor can clear it', async () => {
  const h = setup({ doublePaste: 'always' });
  await expect(teamsSend({ target: await teamsProbe(selection), text }, timing)).rejects.toThrow('CAPABILITY_UNAVAILABLE');
  expect(h.clicks.send).toBe(0);
  expect(h.editor.textContent).toBe('');
});

test('a server id older than the click window never confirms', async () => {
  const h = setup({ serverAge: 10 * 60 * 1000 });
  await expect(teamsSend({ target: await teamsProbe(selection), text }, timing)).rejects.toThrow('OUTCOME_UNKNOWN');
  expect(h.clicks.send).toBe(1);
});

test('links, a first-use toolbar and inline formatting do not block a normal send', async () => {
  const h = setup({ lazyToolbar: true });
  const target = await teamsProbe(selection);
  const withLink = '資料はこちら https://example.com/a?b=1\n確認お願いします ✅';
  expect(await teamsSend({ target, text: withLink }, timing)).toEqual({ messageId: h.clicks.id });
  expect(h.clicks.send).toBe(1);
});

test('a failure after the paste leaves no unconfirmed text in the composer', async () => {
  const h = setup({ switchOnPaste: true });
  await expect(teamsSend({ target: await teamsProbe(selection), text }, timing)).rejects.toThrow('TARGET_MISMATCH');
  expect(h.clicks.send).toBe(0);
  expect(h.editor.textContent).toBe('');
});

test('a focused empty editor with CKEditor filler characters still sends', async () => {
  const h = setup();
  // A focused CKEditor keeps invisible inline-filler characters (U+2060) in its
  // empty placeholder paragraph (observed live).
  h.editor.querySelector('.ck-placeholder')!.insertAdjacentText('afterbegin', '\u2060'.repeat(7));
  expect(await teamsSend({ target: await teamsProbe(selection), text }, timing)).toEqual({ messageId: h.clicks.id });
  expect(h.clicks.send).toBe(1);
});

test('text that is only invisible characters is never sent', async () => {
  const h = setup();
  await expect(teamsSend({ target: await teamsProbe(selection), text: '\u200B \u2060' }, timing)).rejects.toThrow('CAPABILITY_UNAVAILABLE');
  expect(h.clicks.send).toBe(0);
});
