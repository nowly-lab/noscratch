// Product-owned X (x.com) adapter. It reads only the visible page and never
// calls X APIs. Sending never posts: a reply or new post becomes an official
// Web Intent URL that the extension opens in a new tab, and a quote opens X's
// own quote dialog for the bound post (repost button → 「引用する」) with the
// text pasted in. The user presses Post themselves.
import { z } from 'zod';
import {
  assertTarget,
  defineTool,
  outputSchema,
  readSchema,
  selectionSchema,
  targetSchema,
  type Output,
  type Read,
  type Selection,
  type Target,
} from './contracts.js';

export const xMode = z.enum(['reply', 'quote', 'post']);
export type XMode = z.infer<typeof xMode>;
export const xText = z.string().min(1).max(4000);
export const composeSchema = z.strictObject({ target: targetSchema, text: xText });
export const composedSchema = z.union([
  z.strictObject({ intentUrl: z.url() }),
  z.strictObject({ dialog: z.literal('quote'), inserted: z.literal(true) }),
]);
export type Compose = z.infer<typeof composeSchema>;
export type Composed = z.infer<typeof composedSchema>;

const postId = /^\d{1,25}$/;
const handlePath = /^\/([A-Za-z0-9_]{1,15})$/;
const statusPath = /^\/[A-Za-z0-9_]{1,15}\/status\/(\d{1,25})$/;

function signedInHandle(): string {
  const href = document.querySelector('a[data-testid="AppTabBar_Profile_Link"]')?.getAttribute('href') || '';
  const handle = href.match(handlePath)?.[1];
  if (!handle) throw Error('TARGET_MISMATCH');
  return handle.toLowerCase();
}
// The post's own permalink, not a quoted card's (quoted cards sit in role=link).
export function xStatusId(article: Element): string | null {
  for (const time of article.querySelectorAll('a[href*="/status/"] time')) {
    const link = time.closest('a');
    if (!link || time.closest('article') !== article || link.parentElement?.closest('[role="link"]')) continue;
    const id = new URL(link.getAttribute('href') || '', 'https://x.com').pathname.match(statusPath)?.[1];
    if (id) return id;
  }
  return null;
}
function ownText(article: Element): string {
  const body = [...article.querySelectorAll('[data-testid="tweetText"]')].find(
    (node) => node.closest('article') === article && !node.closest('[role="link"]'),
  );
  return ((body instanceof HTMLElement ? body.innerText : '') || body?.textContent || '').trim();
}
function author(article: Element): string {
  for (const link of article.querySelectorAll('[data-testid="User-Name"] a[href]')) {
    const handle = (link.getAttribute('href') || '').match(handlePath)?.[1];
    if (handle) return handle;
  }
  return '';
}
const posts = () => [...document.querySelectorAll('article[data-testid="tweet"]')];

function snapshot(selection: Selection) {
  if (location.origin !== 'https://x.com') throw Error('TARGET_MISMATCH');
  const mode = xMode.safeParse(selection.threadId);
  if (!mode.success) throw Error('TARGET_MISMATCH');
  const handle = signedInHandle();
  if (mode.data === 'post') {
    if (
      selection.conversationId !== 'home' ||
      selection.messageId !== 'home' ||
      location.pathname !== '/home' ||
      !document.querySelector('[data-testid="tweetTextarea_0"]')
    )
      throw Error('TARGET_MISMATCH');
  } else if (
    selection.conversationId !== selection.messageId ||
    !postId.test(selection.messageId) ||
    !posts().some((article) => xStatusId(article) === selection.messageId)
  )
    throw Error('TARGET_MISMATCH');
  return { handle, href: location.href };
}

export async function xProbe(input: Selection): Promise<Target> {
  const selection = selectionSchema.parse(input),
    before = snapshot(selection);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(before.handle));
  const after = snapshot(selection);
  if (after.handle !== before.handle || after.href !== before.href) throw Error('TARGET_MISMATCH');
  const workspaceId =
    'XA' +
    [...new Uint8Array(digest)]
      .map((n) => n.toString(16).padStart(2, '0'))
      .join('')
      .slice(0, 24)
      .toUpperCase();
  return { ...selection, provider: 'x', workspaceId, accountId: before.handle };
}

const selectionOf = (target: Target): Selection => ({
  conversationId: target.conversationId,
  threadId: target.threadId,
  messageId: target.messageId,
});

export async function xRead(input: Read): Promise<Output> {
  const read = readSchema.parse(input);
  if (read.cursor || read.target.threadId === 'post') throw Error('CAPABILITY_UNAVAILABLE');
  assertTarget(await xProbe(selectionOf(read.target)), read.target);
  const visible = posts().flatMap((article) => {
    const ts = xStatusId(article);
    return ts ? [{ ts, text: ownText(article).slice(0, 16000), user: author(article) }] : [];
  });
  const selected = visible.find((m) => m.ts === read.target.messageId);
  if (!selected) throw Error('TARGET_MISMATCH');
  const messages = [selected, ...visible.filter((m) => m.ts !== selected.ts)].slice(0, Math.min(read.limit, 100));
  return { messages, has_more: false, response_metadata: { next_cursor: '' }, completeness: 'partial', attachments: 'unsupported' };
}

export function xIntentUrl(target: Target, text: string): string {
  const mode = xMode.parse(target.threadId),
    body = xText.parse(text);
  if (mode === 'quote') throw Error('CAPABILITY_UNAVAILABLE');
  const params = new URLSearchParams({ text: body });
  if (mode === 'reply') {
    if (!postId.test(target.messageId)) throw Error('TARGET_MISMATCH');
    params.set('in_reply_to', target.messageId);
  }
  return 'https://x.com/intent/post?' + params.toString().replace(/\+/g, '%20');
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor<T>(find: () => T | null | undefined, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = find();
    if (found) return found;
    if (Date.now() >= deadline) throw Error('CAPABILITY_UNAVAILABLE');
    await sleep(50);
  }
}
// Whitespace is ignored: editors render line breaks as blocks, so innerText and
// textContent disagree on newlines. Duplicated or missing text still differs.
const flat = (value: string) => value.replace(/\s+/g, '');
const editorText = (editor: HTMLElement) => flat(editor.innerText || editor.textContent || '');
function paste(editor: HTMLElement, text: string) {
  editor.focus();
  const data = new DataTransfer();
  data.setData('text/plain', text);
  editor.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
}
// The quote dialog shows no status id, so its card (outside any nested quote)
// must match the bound post exactly: one author handle, one timestamp and the
// same post text.
type Card = { author: string; datetime: string; text: string };
function ownDatetime(article: Element): string {
  for (const time of article.querySelectorAll('a[href*="/status/"] time[datetime]')) {
    const link = time.closest('a');
    if (link && time.closest('article') === article && !link.parentElement?.closest('[role="link"]')) return time.getAttribute('datetime') || '';
  }
  return '';
}
function quoteCardMatches(dialog: Element, expected: Card): boolean {
  const outside = (node: Element) => !node.closest('[data-testid="nestedQuotePreview"]');
  const names = [...dialog.querySelectorAll('[data-testid="User-Name"]')].filter(outside);
  const times = [...dialog.querySelectorAll('time[datetime]')].filter(outside);
  const texts = [...dialog.querySelectorAll('[data-testid="tweetText"]')].filter(outside);
  const handles = names.flatMap((name) => [...name.querySelectorAll('span')].map((span) => (span.textContent || '').trim()).filter((value) => /^@[A-Za-z0-9_]{1,15}$/.test(value)));
  const text = texts[0] instanceof HTMLElement ? texts[0].innerText || texts[0].textContent || '' : '';
  return names.length === 1 && handles.length === 1 && handles[0]!.slice(1).toLowerCase() === expected.author &&
    times.length === 1 && times[0]!.getAttribute('datetime') === expected.datetime &&
    texts.length <= 1 && flat(text) === flat(expected.text);
}
// X's editor can drop or duplicate text pasted right after the dialog mounts,
// so wait for it to settle, verify the result and retry once. The flow refuses
// any menu or dialog that was already open, binds to the dialog it opened,
// re-checks the account and the quote card before every edit and before
// success, and only ever removes text this operation pasted.
export async function xOpenQuoteDialog(target: Target, text: string, { timeoutMs = 5000, settleMs = 300 } = {}): Promise<Composed> {
  const body = xText.parse(text), mine = flat(body);
  if (target.threadId !== 'quote') throw Error('TARGET_MISMATCH');
  const editorSelector = '[role="dialog"] [data-testid="tweetTextarea_0"]';
  if (document.querySelector('[role="menu"]') || document.querySelector(editorSelector)) throw Error('CAPABILITY_UNAVAILABLE');
  const article = posts().find((candidate) => xStatusId(candidate) === target.messageId);
  const expected: Card = article ? { author: author(article).toLowerCase(), datetime: ownDatetime(article), text: ownText(article) } : { author: '', datetime: '', text: '' };
  const repost = article?.querySelector('[data-testid="retweet"], [data-testid="unretweet"]');
  if (!expected.author || !expected.datetime || !(repost instanceof HTMLElement)) throw Error('CAPABILITY_UNAVAILABLE');
  repost.click();
  const quote = await waitFor(() => document.querySelector<HTMLElement>('[role="menu"] a[href="/compose/post"][role="menuitem"]'), timeoutMs);
  quote.click();
  const editor = await waitFor(() => document.querySelector<HTMLElement>(editorSelector), timeoutMs);
  const dialog = editor.closest('[role="dialog"]');
  const ownedByUs = () => {
    if (location.origin !== 'https://x.com' || signedInHandle() !== target.accountId) throw Error('TARGET_MISMATCH');
    if (!dialog || !editor.isConnected || editor.closest('[role="dialog"]') !== dialog || !quoteCardMatches(dialog, expected)) throw Error('TARGET_MISMATCH');
  };
  ownedByUs();
  for (let attempt = 0; attempt < 2; attempt++) {
    await sleep(settleMs);
    ownedByUs();
    const current = editorText(editor);
    if (current) {
      // Only a failed earlier paste of ours (repeats of the body) may be removed.
      if (attempt === 0 || current.split(mine).some((part) => part !== '')) throw Error('CAPABILITY_UNAVAILABLE');
      editor.focus();
      if (typeof document.execCommand === 'function') {
        document.execCommand('selectAll');
        document.execCommand('delete');
      }
      if (editorText(editor)) editor.textContent = '';
    }
    paste(editor, body);
    await sleep(settleMs);
    ownedByUs();
    if (editorText(editor) === mine) return { dialog: 'quote', inserted: true };
  }
  throw Error('CAPABILITY_UNAVAILABLE');
}

export async function xOpenComposer(input: Compose): Promise<Composed> {
  const compose = composeSchema.parse(input);
  assertTarget(await xProbe(selectionOf(compose.target)), compose.target);
  if (compose.target.threadId === 'quote') return xOpenQuoteDialog(compose.target, compose.text);
  return { intentUrl: xIntentUrl(compose.target, compose.text) };
}

export const xPlugin = {
  name: 'x' as const,
  displayName: 'x',
  urlPatterns: ['https://x.com/*'],
  tools: [
    defineTool({
      name: 'inspect_context',
      description: 'Resolve signed-in account and selected target on this exact tab. Internal capture probe.',
      input: selectionSchema,
      output: targetSchema,
      handle: xProbe,
    }),
    defineTool({
      name: 'read_posts',
      description: 'Read only the bound post and other posts visible on this page. Images and videos are unavailable.',
      input: readSchema,
      output: outputSchema,
      handle: xRead,
    }),
    defineTool({
      name: 'open_composer',
      description: 'Open X\'s own composer for the bound reply, quote or post with the final text. It never posts; the user presses Post.',
      input: composeSchema,
      output: composedSchema,
      handle: xOpenComposer,
    }),
  ],
};
