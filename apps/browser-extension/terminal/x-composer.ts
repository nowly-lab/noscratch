// Opens X's official post composer (Web Intent) for a bound X reply or post.
// The page adapter only proposes the URL; it is revalidated here and opened as
// a new tab by the extension, so no page script can open windows. A quote is
// opened by the adapter as X's own in-page quote dialog. Nothing is posted
// until the user presses Post on X.
import { z } from 'zod';

const Composed = z.union([
  z.strictObject({ intentUrl: z.string() }),
  z.strictObject({ dialog: z.literal('quote'), inserted: z.literal(true) }),
]);
export type ComposerOpened = { opened: true; composer: 'new-tab'; composerTabId: string } | { opened: true; composer: 'quote-dialog' };
export type ComposerTabs = {
  get(tabId: number): Promise<{ index?: number; windowId?: number }>;
  create?(options: { url: string; index: number; windowId: number; openerTabId: number; active: boolean }): Promise<{ id?: number }>;
};

export function parseXIntent(raw: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw Error('TARGET_MISMATCH'); }
  const keys = [...url.searchParams.keys()];
  const text = url.searchParams.get('text'), reply = url.searchParams.get('in_reply_to');
  const valid =
    url.protocol === 'https:' && url.host === 'x.com' && !url.username && !url.password && url.pathname === '/intent/post' && !url.hash &&
    keys.length === new Set(keys).size && keys.every(key => ['text', 'in_reply_to'].includes(key)) &&
    !!text && text.length <= 4000 &&
    (reply === null || /^\d{1,25}$/.test(reply));
  if (!valid) throw Error('TARGET_MISMATCH');
  return url;
}

type Json = z.infer<ReturnType<typeof z.json>>;
// The trusted request arguments (bound target and approved text) decide the
// operation; the page-world result must match them exactly.
const Request = z.looseObject({
  text: z.string().min(1).max(4000),
  target: z.looseObject({ provider: z.literal('x'), threadId: z.enum(['reply', 'quote', 'post']), conversationId: z.string(), messageId: z.string() }),
});
function expectedIntent(request: z.infer<typeof Request>): string {
  const { target, text } = request, params = new URLSearchParams({ text });
  if (target.threadId === 'reply') {
    if (!/^\d{1,25}$/.test(target.messageId) || target.conversationId !== target.messageId) throw Error('TARGET_MISMATCH');
    params.set('in_reply_to', target.messageId);
  } else if (target.conversationId !== 'home' || target.messageId !== 'home') throw Error('TARGET_MISMATCH');
  return parseXIntent('https://x.com/intent/post?' + params.toString().replace(/\+/g, '%20')).toString();
}
export async function openXComposer(result: Json, requestArguments: Record<string, Json>, sourceTabId: number, tabs: ComposerTabs): Promise<ComposerOpened> {
  const parsed = Composed.safeParse(result), request = Request.safeParse(requestArguments);
  if (!parsed.success || !request.success) throw Error('TARGET_MISMATCH');
  const mode = request.data.target.threadId;
  if ('dialog' in parsed.data) {
    if (mode !== 'quote') throw Error('TARGET_MISMATCH');
    return { opened: true, composer: 'quote-dialog' };
  }
  if (mode === 'quote') throw Error('TARGET_MISMATCH');
  const url = parseXIntent(parsed.data.intentUrl);
  if (url.toString() !== expectedIntent(request.data)) throw Error('TARGET_MISMATCH');
  const source = await tabs.get(sourceTabId);
  if (!tabs.create || source.index === undefined || source.windowId === undefined) throw Error('CAPABILITY_UNAVAILABLE');
  const tab = await tabs.create({ url: url.toString(), index: source.index + 1, windowId: source.windowId, openerTabId: sourceTabId, active: true });
  return { opened: true, composer: 'new-tab', composerTabId: String(tab.id ?? '') };
}
