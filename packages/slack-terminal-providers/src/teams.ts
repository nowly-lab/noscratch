// Product-owned adapter for personal Microsoft Teams (teams.live.com/v2),
// observed 2026-11-11. The URL carries no conversation id, so the open chat is
// identified by the Send button's data-track-thread-id and the selected
// left-rail item; both must name the bound chat. The account is the MRI in the
// me-control avatar URL. Sending pastes into the chat's own editor and presses
// its Send button: a plain message in the same chat, never a quote.
import {
  assertTarget,
  makePlugin,
  selectionSchema,
  sendSchema,
  type Output,
  type Read,
  type Selection,
  type Send,
  type Sent,
  type Target,
  type ToolContext,
} from './contracts.js';

const CHAT = /^(48:notes|19:[A-Za-z0-9._@:-]{1,200})$/;
const SERVER_ID = /^\d{13}$/;
const MESSAGES = '[data-tid="message-pane-layout"] [data-tid="chat-pane-message"][data-mid]';
const EDITOR = '[data-tid="ckeditor"][role="textbox"][contenteditable="true"]';
const SEND_BUTTON = 'button[name="send"][data-track-thread-id]';
export const TEAMS_SEND_LIMIT = 20000;

function account(): string {
  const src = document.querySelector('[data-tid="me-control-avatar"] img')?.getAttribute('src') || '';
  const mri = decodeURIComponent(src.match(/\/users\/([^/?#]+)\/profilepicture/)?.[1] || '');
  return /^8:live:[A-Za-z0-9._-]{1,120}$/.test(mri) ? mri : '';
}
function selectedChat(): string {
  const ids = [...document.querySelectorAll('[role="treeitem"][data-item-type="chat"]')].flatMap((item) => {
    try {
      const names: unknown = JSON.parse(item.getAttribute('data-tabster') || '{}')?.observed?.names;
      return Array.isArray(names) && names.includes('LeftRailSelectedItem') ? names.filter((name): name is string => typeof name === 'string' && CHAT.test(name)) : [];
    } catch {
      return [];
    }
  });
  // A chat can be listed twice (pinned and recent); the selected id must be one.
  const unique = [...new Set(ids)];
  return unique.length === 1 ? unique[0]! : '';
}
function sendButtons() {
  return [...document.querySelectorAll<HTMLElement>(SEND_BUTTON)];
}
// The chat shown in the message pane: the Send button and the left rail agree.
function openChat(): string {
  const buttons = sendButtons();
  const fromButton = buttons.length === 1 ? buttons[0]!.getAttribute('data-track-thread-id') || '' : '';
  return CHAT.test(fromButton) && fromButton === selectedChat() ? fromButton : '';
}
// Whitespace and zero-width characters are ignored: a focused CKEditor keeps
// U+2060 inline-filler characters in an empty paragraph (observed live).
const flat = (value: string) => value.replace(/[\s\u200B-\u200D\u2060\uFEFF]+/g, '');
function textOf(element: Element): string {
  const copy = element.cloneNode(true) as HTMLElement;
  copy.querySelectorAll('img[alt]').forEach((img) => img.replaceWith(img.getAttribute('alt') || ''));
  copy.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
  copy.querySelectorAll('p').forEach((p) => p.append('\n'));
  return (copy.textContent || '').replace(/\n+$/, '');
}
function messages() {
  return [...document.querySelectorAll(MESSAGES)].flatMap((row) => {
    const ts = row.getAttribute('data-mid') || '';
    const body = row.querySelector(`[id="content-${CSS.escape(ts)}"]`) ?? row;
    if (!SERVER_ID.test(ts)) return [];
    const item = row.closest('[data-tid="chat-pane-item"]');
    return [{ ts, text: textOf(body).trim().slice(0, 16000), user: (item?.querySelector('[data-tid="message-author-name"]')?.textContent || '').trim() }];
  });
}
function snapshot(selection: Selection) {
  if (location.origin !== 'https://teams.live.com' || !location.pathname.startsWith('/v2')) throw Error('TARGET_MISMATCH');
  const accountId = account(), chat = openChat();
  if (!accountId || !chat || selection.conversationId !== chat || selection.threadId !== chat) throw Error('TARGET_MISMATCH');
  const visible = messages();
  if (!visible.some((m) => m.ts === selection.messageId)) throw Error('TARGET_MISMATCH');
  return { accountId, chat, messages: visible };
}
async function workspaceOf(accountId: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(accountId));
  return 'TM' + [...new Uint8Array(digest)].map((n) => n.toString(16).padStart(2, '0')).join('').slice(0, 24).toUpperCase();
}
export async function teamsProbe(input: Selection): Promise<Target> {
  const selection = selectionSchema.parse(input);
  const before = snapshot(selection);
  const workspaceId = await workspaceOf(before.accountId);
  const after = snapshot(selection);
  if (after.accountId !== before.accountId || after.chat !== before.chat) throw Error('TARGET_MISMATCH');
  return { ...selection, provider: 'teams', workspaceId, accountId: before.accountId };
}
const selectionOf = (target: Target): Selection => ({ conversationId: target.conversationId, threadId: target.threadId, messageId: target.messageId });
export async function teamsRead(input: Read): Promise<Output> {
  if (input.cursor) throw Error('CAPABILITY_UNAVAILABLE');
  assertTarget(await teamsProbe(selectionOf(input.target)), input.target);
  const data = snapshot(input.target);
  const selected = data.messages.find((m) => m.ts === input.target.messageId)!;
  return {
    messages: [selected, ...data.messages.filter((m) => m.ts !== selected.ts).reverse()].slice(0, Math.min(input.limit, 100)),
    has_more: false,
    response_metadata: { next_cursor: '' },
    completeness: 'partial',
    attachments: 'unsupported',
  };
}

// settleMs: wait after a paste; confirmMs: wait for the server id after Send;
// preClickMs bounds the steps before Send; deadline is the request's expiresAt.
export type TeamsSendTiming = { settleMs?: number; confirmMs?: number; preClickMs?: number; deadline?: number };
const DEADLINE_MARGIN_MS = 1000;
const CLOCK_SKEW_MS = 120000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// An empty CKEditor holds only its placeholder paragraph: no text, no image,
// no other element.
function editorEmpty(editor: HTMLElement) {
  return !flat(textOf(editor)) && [...editor.querySelectorAll('*')].every((node) => node.tagName === 'P' || node.tagName === 'BR');
}
// What pasted text may become in CKEditor (observed live: <p>, <br>, links for
// URLs, emoji images). Anything else (media, files, cards) is not ours.
const TEXT_TAGS = new Set(['P', 'BR', 'A', 'SPAN', 'STRONG', 'EM', 'B', 'I', 'U', 'S', 'CODE']);
const onlyText = (editor: HTMLElement) =>
  [...editor.querySelectorAll('*')].every((node) => TEXT_TAGS.has(node.tagName) || (node.tagName === 'IMG' && !!node.getAttribute('alt')));
// Teams keeps queued files and images in the compose area next to the editor.
// When idle it holds only buttons (file/image pickers, Send) there; anything
// attachment-like outside a button means the person has something pending.
const PENDING = 'img, video, [data-tid*="attachment" i], [data-tid*="file" i], [data-tid*="chiclet" i], [data-tid*="preview" i], [role="listitem"]';
function composeArea(editor: HTMLElement, send: HTMLElement) {
  for (let node = editor.parentElement; node; node = node.parentElement) if (node.contains(send)) return node;
  return null;
}
function composeExtras(area: Element, editor: HTMLElement) {
  return [...area.querySelectorAll('*')]
    .filter((node) => !editor.contains(node) && !node.closest('button'))
    .map((node) => node.tagName + '|' + (node.getAttribute('data-tid') || '') + '|' + (node.matches(PENDING) ? 'pending' : ''));
}
const pending = (extras: string[]) => extras.some((entry) => entry.endsWith('|pending'));
// Clears the editor only through the editor itself, and only when it holds
// nothing but repeats of our own text.
// CKEditor ignores document.execCommand (checked live); it deletes through a
// beforeinput event on a selection of the whole editor.
function removeOwnPaste(editor: HTMLElement, mine: string) {
  const current = flat(textOf(editor));
  if (!current || current.split(mine).some((part) => part !== '')) return;
  editor.focus();
  const selection = window.getSelection(), range = document.createRange();
  range.selectNodeContents(editor);
  selection?.removeAllRanges();
  selection?.addRange(range);
  document.dispatchEvent(new Event('selectionchange'));
  editor.dispatchEvent(new InputEvent('beforeinput', { inputType: 'deleteContentBackward', bubbles: true, cancelable: true, composed: true }));
}
function paste(editor: HTMLElement, text: string) {
  editor.focus();
  const data = new DataTransfer();
  data.setData('text/plain', text);
  editor.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
}
export async function teamsSend(input: Send, timing: TeamsSendTiming = {}): Promise<Sent> {
  const { settleMs = 300, confirmMs = 10000, preClickMs = 8000, deadline = Infinity } = timing;
  const started = Date.now();
  const lastClick = Math.min(started + preClickMs, deadline - DEADLINE_MARGIN_MS);
  const { target, text } = sendSchema.parse(input);
  if (target.provider !== 'teams' || text.length > TEAMS_SEND_LIMIT || Date.now() >= lastClick) throw Error('CAPABILITY_UNAVAILABLE');
  assertTarget(await teamsProbe(selectionOf(target)), target);
  const editors = document.querySelectorAll<HTMLElement>(EDITOR), buttons = sendButtons();
  if (editors.length !== 1 || buttons.length !== 1) throw Error('CAPABILITY_UNAVAILABLE');
  const editor = editors[0]!, send = buttons[0]!, area = composeArea(editor, send);
  // A message, image or file the person is preparing is never touched or sent.
  if (!area || !editorEmpty(editor)) throw Error('CAPABILITY_UNAVAILABLE');
  if (pending(composeExtras(area, editor))) throw Error('CAPABILITY_UNAVAILABLE');
  // Teams mounts parts of the compose area on first use, so the area is
  // compared from right after our paste until the click.
  let extras: string | null = null;
  const owned = () => {
    const now = snapshot(selectionOf(target));
    if (now.accountId !== target.accountId || !editor.isConnected || !send.isConnected) throw Error('TARGET_MISMATCH');
    const current = composeExtras(area, editor);
    if (pending(current) || !onlyText(editor) || (extras !== null && current.join(',') !== extras)) throw Error('CAPABILITY_UNAVAILABLE');
    extras ??= current.join(',');
  };
  const mine = flat(text);
  // Nothing visible to send: never press Send on an empty composer.
  if (!mine) throw Error('CAPABILITY_UNAVAILABLE');
  try {
    let landed = false;
    for (let attempt = 0; attempt < 2 && !landed; attempt++) {
      if (attempt > 0) {
        removeOwnPaste(editor, mine);
        // CKEditor sends its own model, so only the editor may clear it.
        if (!editorEmpty(editor)) throw Error('CAPABILITY_UNAVAILABLE');
      }
      paste(editor, text);
      await sleep(settleMs);
      owned();
      landed = flat(textOf(editor)) === mine;
    }
    if (!landed) throw Error('CAPABILITY_UNAVAILABLE');
    owned();
    if (send.getAttribute('data-track-thread-id') !== target.conversationId || sendButtons().length !== 1) throw Error('TARGET_MISMATCH');
    if (Date.now() >= lastClick) throw Error('CAPABILITY_UNAVAILABLE');
  } catch (error) {
    // Nothing was sent: leave no unconfirmed LLM text in the person's composer.
    removeOwnPaste(editor, mine);
    throw error;
  }
  const seen = new Set([...document.querySelectorAll(MESSAGES)].map((row) => row.getAttribute('data-mid')));
  const clickedAt = Date.now();
  send.click();
  // The new message gets a client id first and Teams' server id once accepted.
  const confirmBy = Date.now() + confirmMs;
  for (;;) {
    const sent = [...document.querySelectorAll(MESSAGES)].find((row) => {
      const mid = row.getAttribute('data-mid') || '';
      const body = row.querySelector(`[id="content-${CSS.escape(mid)}"]`);
      // Teams redraws virtualized rows as new elements, so the id itself must be
      // new; server ids are epoch ms, so it must also not predate the click.
      return SERVER_ID.test(mid) && !seen.has(mid) && Number(mid) >= clickedAt - CLOCK_SKEW_MS && body && flat(textOf(body)) === mine;
    });
    if (sent) return { messageId: sent.getAttribute('data-mid')! };
    if (Date.now() >= confirmBy) throw Error('OUTCOME_UNKNOWN');
    await sleep(Math.min(100, confirmMs));
  }
}
export const teamsPlugin = makePlugin('teams', ['https://teams.live.com/*'], teamsProbe, teamsRead, (input, context: ToolContext) =>
  teamsSend(input, { deadline: context.expiresAt }),
);
