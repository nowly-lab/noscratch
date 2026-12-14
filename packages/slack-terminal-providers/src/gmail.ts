// Product-owned adapter. Based on the retained terminal/gmail-context DOM contract.
import {
  assertTarget,
  makePlugin,
  selectionSchema,
  type Selection,
  type Target,
  type Read,
  type Output,
  sendSchema,
  type Send,
  type Sent,
} from './contracts.js';
function snapshot(selection: Selection) {
  if (location.origin !== 'https://mail.google.com' || !/^\/mail\/u\/\d+\//.test(location.pathname))
    throw Error('TARGET_MISMATCH');
  const emails = [...document.querySelectorAll('a[aria-label]')]
    .filter((a) => /Google/.test(a.getAttribute('aria-label') || ''))
    .map((a) =>
      a
        .getAttribute('aria-label')
        ?.match(/[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0]
        ?.toLowerCase(),
    )
    .filter(Boolean);
  const accounts = new Set(emails);
  if (accounts.size !== 1) throw Error('TARGET_MISMATCH');
  const accountId = emails[0]!;
  const heading = document.querySelector('[role="main"] .hP[data-legacy-thread-id]');
  const threadId = heading?.getAttribute('data-legacy-thread-id');
  if (
    !threadId ||
    !/^[a-f0-9]{8,32}$/.test(threadId) ||
    threadId !== selection.threadId ||
    threadId !== selection.conversationId
  )
    throw Error('TARGET_MISMATCH');
  const rows = [...document.querySelectorAll('[role="main"] .adn[data-legacy-message-id]')];
  const messages = rows.flatMap((row) => {
    const ts = row.getAttribute('data-legacy-message-id'),
      body = row.querySelector('.a3s');
    if (!ts || !body || !/^[a-f0-9]{8,32}$/.test(ts)) return [];
    return [
      {
        ts,
        text: (body.textContent || '').trim().slice(0, 16000),
        user: row.querySelector('.gD[email]')?.getAttribute('email') || '',
      },
    ];
  });
  if (!messages.some((m) => m.ts === selection.messageId)) throw Error('TARGET_MISMATCH');
  return { accountId, threadId, messages, href: location.href };
}
export async function gmailProbe(input: Selection): Promise<Target> {
  const selection = selectionSchema.parse(input),
    before = snapshot(selection);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(before.accountId));
  const after = snapshot(selection);
  if (after.accountId !== before.accountId || after.href !== before.href) throw Error('TARGET_MISMATCH');
  const workspaceId =
    'GM' +
    [...new Uint8Array(digest)]
      .map((n) => n.toString(16).padStart(2, '0'))
      .join('')
      .slice(0, 24)
      .toUpperCase();
  return { ...selection, provider: 'gmail', workspaceId, accountId: before.accountId };
}
export async function gmailRead(input: Read): Promise<Output> {
  if (input.cursor) throw Error('CAPABILITY_UNAVAILABLE');
  assertTarget(
    await gmailProbe({
      conversationId: input.target.conversationId,
      threadId: input.target.threadId,
      messageId: input.target.messageId,
    }),
    input.target,
  );
  const data = snapshot(input.target);
  if (data.accountId !== input.target.accountId) throw Error('TARGET_MISMATCH');
  const selected = data.messages.find((m) => m.ts === input.target.messageId)!;
  const messages = [selected, ...data.messages.filter((m) => m.ts !== selected.ts)].slice(
    0,
    Math.min(input.limit, 100),
  );
  return {
    messages,
    has_more: false,
    response_metadata: { next_cursor: '' },
    completeness: 'partial',
    attachments: 'unsupported',
  };
}

// Sending presses Gmail's own buttons on the bound message (observed 2026-11-11,
// see the plan's DOM facts): the message options menu, Reply all (24) or Reply
// (94), the inline reply's editor and Send. Every step before Send fails closed
// and leaves whatever Gmail opened in place; Send is pressed at most once.
// preClickMs bounds every step before Send together. deadline is when the Mac
// app stops waiting (the request's expiresAt): Send is never pressed within a
// second of it, so the app never shows 「送れたか分かりません」 for a reply this
// script sends afterwards (a manual resend would then go out twice).
export type GmailSendTiming = { menuMs?: number; editorMs?: number; settleMs?: number; confirmMs?: number; preClickMs?: number; deadline?: number };
const DEADLINE_MARGIN_MS = 1000;
const REPLY_ALL = '24';
const REPLY = '94';
// The options button has no locale-independent label or aria-haspopup; its class
// is the only stable handle seen. Not finding exactly one stops before any click.
const OPTIONS_BUTTON = 'button.Wsq5Cf';
const EDITOR = '[role="textbox"][g_editable="true"][contenteditable="true"]';
const SEND_BUTTON = '[role="button"].aoO';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor<T>(find: () => T | null | undefined, timeoutMs: number, error = 'CAPABILITY_UNAVAILABLE'): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = find();
    if (found) return found;
    if (Date.now() >= deadline) throw Error(error);
    await sleep(Math.min(50, timeoutMs));
  }
}
const shown = (element: Element) =>
  typeof element.checkVisibility === 'function' ? element.checkVisibility() : true;
const actionMenus = () =>
  [...document.querySelectorAll('[role="menu"]')].filter((menu) => menu.querySelector('[data-action-type]') && shown(menu));
const openReplies = () => [...document.querySelectorAll<HTMLInputElement>('[role="main"] input[name="rm"]')];
// Whitespace is ignored (line breaks render as <br> or blocks); Gmail's
// non-editable placeholder is not part of the text.
const flat = (value: string) => value.replace(/\s+/g, '');
function editorText(editor: HTMLElement) {
  const copy = editor.cloneNode(true) as HTMLElement;
  copy.querySelectorAll('[contenteditable="false"], [aria-hidden="true"]').forEach((node) => node.remove());
  // Gmail renders a pasted emoji as <img data-emoji="🙏" alt="🙏">.
  copy.querySelectorAll('img[data-emoji], img[alt]').forEach((img) => img.replaceWith(img.getAttribute('data-emoji') || img.getAttribute('alt') || ''));
  return flat(copy.textContent || '');
}
function paste(editor: HTMLElement, text: string) {
  editor.focus();
  const data = new DataTransfer();
  data.setData('text/plain', text);
  editor.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
}
function replyRoot(rm: HTMLInputElement) {
  for (let node = rm.parentElement; node && node.closest('[role="main"]'); node = node.parentElement)
    if (node.querySelector(EDITOR) && node.querySelector(SEND_BUTTON)) return node;
  return null;
}
const hidden = (root: Element, name: string) => root.querySelector<HTMLInputElement>(`input[name="${name}"]`)?.value || '';
export async function gmailSend(input: Send, timing: GmailSendTiming = {}): Promise<Sent> {
  const { menuMs = 3000, editorMs = 5000, settleMs = 300, confirmMs = 8000, preClickMs = 10000, deadline = Infinity } = timing;
  const started = Date.now(), href = location.href;
  const lastClick = Math.min(started + preClickMs, deadline - DEADLINE_MARGIN_MS);
  if (Date.now() >= lastClick) throw Error('CAPABILITY_UNAVAILABLE');
  const within = (ms: number) => Math.max(0, Math.min(ms, lastClick - Date.now()));
  const { target, text } = sendSchema.parse(input);
  if (target.provider !== 'gmail') throw Error('TARGET_MISMATCH');
  const selection = { conversationId: target.conversationId, threadId: target.threadId, messageId: target.messageId };
  const bound = () => {
    if (location.href !== href) throw Error('TARGET_MISMATCH');
    if (snapshot(selection).accountId !== target.accountId) throw Error('TARGET_MISMATCH');
    const row = document.querySelector(`[role="main"] .adn[data-legacy-message-id="${CSS.escape(target.messageId)}"]`);
    const messageRef = row?.getAttribute('data-message-id');
    if (!row || !messageRef) throw Error('TARGET_MISMATCH');
    return { row, messageRef };
  };
  assertTarget(await gmailProbe(selection), target);
  const { row, messageRef } = bound();
  // A reply the person is writing, or a menu already open, is never touched.
  if (openReplies().length || actionMenus().length) throw Error('CAPABILITY_UNAVAILABLE');
  const options = row.querySelectorAll<HTMLElement>(OPTIONS_BUTTON);
  if (options.length !== 1) throw Error('CAPABILITY_UNAVAILABLE');
  options[0]!.click();
  const menu = await waitFor(() => {
    const menus = actionMenus();
    return menus.length === 1 ? menus[0] : null;
  }, within(menuMs));
  const item =
    menu.querySelector<HTMLElement>(`[role="menuitem"][data-action-type="${REPLY_ALL}"]`) ??
    menu.querySelector<HTMLElement>(`[role="menuitem"][data-action-type="${REPLY}"]`);
  if (!item) {
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
    throw Error('CAPABILITY_UNAVAILABLE');
  }
  item.click();
  // One deadline for the reply form and its editor.
  const editorDeadline = Date.now() + within(editorMs);
  const rm = await waitFor(() => {
    const replies = openReplies();
    return replies.length === 1 ? replies[0] : null;
  }, editorDeadline - Date.now());
  const root = await waitFor(() => replyRoot(rm), Math.max(0, editorDeadline - Date.now()));
  const editor = root.querySelector<HTMLElement>(EDITOR)!;
  const draft = hidden(root, 'draft'), rt = hidden(root, 'rt');
  // The reply Gmail opened must answer the bound message in the bound thread.
  const owned = () => {
    bound();
    if (!rm.isConnected || !editor.isConnected || !root.contains(editor)) throw Error('CAPABILITY_UNAVAILABLE');
    if (rm.value !== messageRef || hidden(root, 'lts') !== target.threadId) throw Error('TARGET_MISMATCH');
  };
  owned();
  if (!/^#?msg-[a-z]:r-?\d+$/.test(draft) || !rt) throw Error('CAPABILITY_UNAVAILABLE');
  const mine = flat(text);
  let landed = false;
  for (let attempt = 0; attempt < 2 && !landed; attempt++) {
    const current = editorText(editor);
    if (current) {
      // Only an earlier paste of ours (repeats of the body) may be removed.
      if (attempt === 0 || current.split(mine).some((part) => part !== '')) throw Error('CAPABILITY_UNAVAILABLE');
      editor.focus();
      if (typeof document.execCommand === 'function') {
        document.execCommand('selectAll');
        document.execCommand('delete');
      }
      if (editorText(editor))
        for (const node of [...editor.childNodes])
          if (!(node instanceof Element && (node.getAttribute('contenteditable') === 'false' || node.getAttribute('aria-hidden') === 'true'))) node.remove();
    }
    paste(editor, text);
    await sleep(settleMs);
    owned();
    landed = editorText(editor) === mine;
  }
  if (!landed) throw Error('CAPABILITY_UNAVAILABLE');
  const send = root.querySelector<HTMLElement>(SEND_BUTTON);
  if (!send) throw Error('CAPABILITY_UNAVAILABLE');
  owned();
  if (Date.now() >= lastClick) throw Error('CAPABILITY_UNAVAILABLE');
  // rt names the thread, so an undo notice from an earlier reply in it may still
  // be showing; only a notice that appears after this click counts, and only
  // once this reply form is gone. The new message row names this draft exactly.
  const undo = () => document.querySelector(`#link_undo[param="${CSS.escape(rt)}"]`);
  const earlierNotice = undo();
  send.click();
  await waitFor(
    () => {
      const notice = undo();
      return (
        document.querySelector(`[role="main"] .adn[data-message-id="${CSS.escape(draft)}"]`) ??
        (notice && notice !== earlierNotice && !rm.isConnected ? notice : null)
      );
    },
    confirmMs,
    'OUTCOME_UNKNOWN',
  );
  return { messageId: draft.replace(/^#/, '') };
}
export const gmailPlugin = makePlugin('gmail', ['https://mail.google.com/*'], gmailProbe, gmailRead, (input, context) =>
  gmailSend(input, { deadline: context.expiresAt }),
);
