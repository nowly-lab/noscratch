import { z } from 'zod';
import { ReplyContext } from './reply-contracts.cjs';
import type { ReplyContext as ReplyContextValue, ReplyMessage } from './types.cjs';
const ts = z.string().regex(/^\d{10,16}\.\d{6}$/);
export const Target = z.strictObject({
  type: z.literal('read-thread'),
  tabId: z.number().int().positive(),
  workspaceId: z.string().regex(/^T[A-Z0-9]{5,30}$/),
  channelId: z.string().regex(/^[CDG][A-Z0-9]{5,30}$/),
  messageTs: ts,
  threadTs: ts,
});
const Page = z.object({
  messages: z.array(z.object({ ts, thread_ts: ts.optional(), text: z.string(), user: z.string().optional() })),
  has_more: z.boolean(),
  response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
});
export type ThreadPageRequest = { threadId: string; limit: number; cursor?: string };
export async function readThread(raw: unknown, { readPage }: { readPage?: (request: ThreadPageRequest) => unknown } = {}): Promise<ReplyContextValue> {
  const target = Target.parse(raw);
  if (typeof readPage !== 'function') throw Error('CAPTURE_UNAVAILABLE: registered provider required');
  const get = async (root: string, cursor?: string) =>
    Page.parse(await readPage({ threadId: root, limit: 100, ...(cursor ? { cursor } : {}) }));
  let root = target.threadTs,
    page = await get(root);
  // conversations.replies may resolve a selected reply to its parent; never infer from DOM order.
  const selected = page.messages.find((m) => m.ts === target.messageTs);
  if (selected?.thread_ts && selected.thread_ts !== root) {
    root = selected.thread_ts;
    page = await get(root);
  }
  const found = new Map<string, ReplyMessage>(),
    cursors = new Set<string>();
  let complete = false;
  for (let index = 0; index < 20; index++) {
    for (const message of page.messages) {
      if (message.ts !== root && message.thread_ts !== root)
        throw Error('別スレッドのメッセージが含まれるため取得を中断しました。');
      found.set(message.ts, { ts: message.ts, author: message.user || '', text: message.text });
    }
    const cursor = page.response_metadata?.next_cursor;
    if (!page.has_more && !cursor) {
      complete = true;
      break;
    }
    if (!cursor || cursors.has(cursor)) throw Error('スレッドの続きの取得を確認できません。');
    cursors.add(cursor);
    page = await get(root, cursor);
  }
  if (!found.has(root) || !found.has(target.messageTs))
    throw Error('親メッセージと選択したメッセージを同じスレッドで確認できません。');
  const sorted = [...found.values()].sort((a, b) => a.ts.localeCompare(b.ts));
  const required = [...new Set([root, target.messageTs])].flatMap((id) => found.get(id) ?? []);
  if (required.some((m) => m.text.length > 16000)) throw Error('対象メッセージが長すぎるため取得できません。');
  const size = (m: ReplyMessage) => JSON.stringify(m).length,
    bytes = (m: ReplyMessage) => Buffer.byteLength(JSON.stringify(m));
  let chars = required.reduce((n, m) => n + size(m), 0),
    length = required.reduce((n, m) => n + bytes(m), 0);
  const keep = new Set(required.map((m) => m.ts));
  for (const message of sorted) {
    if (keep.has(message.ts)) continue;
    if (
      keep.size >= 180 ||
      message.text.length > 16000 ||
      chars + size(message) > 42000 ||
      length + bytes(message) > 80000
    ) {
      complete = false;
      break;
    }
    keep.add(message.ts);
    chars += size(message);
    length += bytes(message);
  }
  const messages = sorted.filter((m) => keep.has(m.ts));
  return ReplyContext.parse({
    workspaceId: target.workspaceId,
    workspaceName: target.workspaceId,
    channelId: target.channelId,
    messageTs: target.messageTs,
    threadTs: root,
    messages,
    completeness: complete ? 'complete' : 'partial',
    note: complete
      ? `親メッセージから${messages.length}件を取得しました。添付ファイルの内容は含みません。`
      : `親メッセージから取得しましたが、上限のため一部を省略しています（${messages.length}件）。選択したメッセージを含みます。添付ファイルの内容は含みません。`,
  });
}
