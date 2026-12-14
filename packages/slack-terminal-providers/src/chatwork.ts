// Minimal read-only adaptation of OpenTabs plugins/chatwork/chatwork-gateway.ts.
// MIT repository license; see ../THIRD_PARTY_LICENSES.txt.
import { z } from 'zod';
import {
  assertTarget,
  makePlugin,
  selectionSchema,
  type Selection,
  type Target,
  type Read,
  type Output,
  type Send,
  type Sent,
} from './contracts.js';
// Chatwork declares these as top-level lexical bindings. They are deliberately
// absent from window/globalThis; keep credentials inside this page world.
declare const myid:string|number|undefined;
declare const MYID:string|number|undefined;
declare const ACCESS_TOKEN:string|undefined;
declare const access_token:string|undefined;
declare const client_ver:string|number|undefined;
declare const CLIENT_VER:string|number|undefined;
const scalar = z.union([z.string(), z.number()]).transform(String);
function auth() {
  if (location.protocol !== 'https:' || !/(^|\.)chatwork\.com$/.test(location.hostname)) throw Error('TARGET_MISMATCH');
  const accountId = scalar.parse(typeof myid!=='undefined'?myid:typeof MYID!=='undefined'?MYID:undefined);
  const token = z
    .string()
    .min(1)
    .parse(typeof ACCESS_TOKEN!=='undefined'?ACCESS_TOKEN:typeof access_token!=='undefined'?access_token:undefined);
  const roomId = location.hash.match(/^#!rid(\d+)/)?.[1];
  if (!/^\d+$/.test(accountId) || !roomId) throw Error('TARGET_MISMATCH');
  return {
    accountId,
    token,
    roomId,
    version: scalar.parse(typeof client_ver!=='undefined'?client_ver:typeof CLIENT_VER!=='undefined'?CLIENT_VER:'1.0'),
  };
}
export async function chatworkProbe(input: Selection): Promise<Target> {
  const selection = selectionSchema.parse(input),
    a = auth();
  if (
    ![...document.querySelectorAll('._message[data-mid][data-rid]')].some(
      (row) =>
        row.getAttribute('data-mid') === selection.messageId &&
        row.getAttribute('data-rid') === a.roomId &&
        row.querySelector('pre'),
    )
  )
    throw Error('TARGET_MISMATCH');
  if (
    selection.conversationId !== a.roomId ||
    !/^\d+$/.test(selection.messageId) ||
    selection.threadId !== selection.messageId
  )
    throw Error('TARGET_MISMATCH');
  return { ...selection, provider: 'chatwork', workspaceId: 'CW' + a.roomId, accountId: a.accountId };
}
export async function chatworkRead(input: Read): Promise<Output> {
  if (input.cursor || input.limit > 100) throw Error('CAPABILITY_UNAVAILABLE');
  assertTarget(
    await chatworkProbe({
      conversationId: input.target.conversationId,
      threadId: input.target.threadId,
      messageId: input.target.messageId,
    }),
    input.target,
  );
  const a = auth(),
    url = new URL('/gateway.php', location.origin);
  for (const [key, value] of Object.entries({
    cmd: 'load_chat',
    myid: a.accountId,
    _v: a.version,
    _av: '5',
    _ma: '',
    _im: '',
    ln: 'ja',
    _t: a.token,
  }))
    url.searchParams.set(key, value);
  const response = await fetch(url.toString(), {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
    body: new URLSearchParams({
      pdata: JSON.stringify({
        desc: 1,
        room_id: Number(a.roomId),
        unread_num: 0,
        last_chat_id: 0,
        first_chat_id: 0,
        file: 1,
        task: 1,
        limit_num: input.limit,
        _: Date.now(),
      }),
    }).toString(),
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw Error('PROVIDER_READ_FAILED');
  const raw = z.object({
    id: scalar.optional(),
    mid: scalar.optional(),
    aid: scalar.optional(),
    msg: z.string().default(''),
  });
  const data = z
    .object({
      status: z.object({ success: z.boolean() }).optional(),
      result: z.object({ chat_list: z.union([z.array(raw), z.record(z.string(), raw)]) }),
    })
    .parse(await response.json());
  if (data.status?.success === false) throw Error('PROVIDER_READ_FAILED');
  assertTarget(
    await chatworkProbe({
      conversationId: input.target.conversationId,
      threadId: input.target.threadId,
      messageId: input.target.messageId,
    }),
    input.target,
  );
  if (a.token !== auth().token) throw Error('TARGET_MISMATCH');
  const messages = Object.values(data.result.chat_list)
    .slice(-input.limit)
    .map((m) => ({ ts: m.id ?? m.mid ?? '', text: m.msg.slice(0, 16000), user: m.aid ?? '' }));
  if (!messages.some((m) => m.ts === input.target.messageId)) throw Error('TARGET_MISMATCH');
  return {
    messages,
    has_more: false,
    response_metadata: { next_cursor: '' },
    completeness: 'partial',
    attachments: 'unsupported',
  };
}
export async function chatworkSend(input: Send): Promise<Sent> {
  const before = auth();
  const page = await chatworkRead({ target: input.target, limit: 100 });
  const selected = page.messages.find((m) => m.ts === input.target.messageId);
  const current = auth();
  if (
    !selected?.user ||
    before.token !== current.token ||
    before.accountId !== current.accountId ||
    before.roomId !== current.roomId
  )
    throw Error('TARGET_MISMATCH');
  const url = new URL('/gateway.php', location.origin);
  for (const [key, value] of Object.entries({
    cmd: 'send_chat',
    myid: current.accountId,
    _v: current.version,
    _av: '5',
    _ma: '',
    _im: '',
    ln: 'ja',
    _t: current.token,
  }))
    url.searchParams.set(key, value);
  const body = `[rp aid=${selected.user} to=${current.roomId}-${selected.ts}] aid:${selected.user}\n${input.text}`;
  // One dispatch only; timeout/disconnect must be journalled as OUTCOME_UNKNOWN.
  const response = await fetch(url.toString(), {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
    body: new URLSearchParams({
      pdata: JSON.stringify({ room_id: Number(current.roomId), msg: body, _: Date.now() }),
    }).toString(),
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw Error('OUTCOME_UNKNOWN');
  const result = z
    .object({
      status: z.object({ success: z.boolean() }).optional(),
      result: z.object({ chat_id: scalar.optional(), message_id: scalar.optional(), id: scalar.optional() }),
    })
    .parse(await response.json());
  const messageId = result.result.chat_id ?? result.result.message_id ?? result.result.id;
  if (result.status?.success === false || !messageId) throw Error('OUTCOME_UNKNOWN');
  return { messageId };
}
export const chatworkPlugin = makePlugin(
  'chatwork',
  ['https://*.chatwork.com/*', 'https://chatwork.com/*'],
  chatworkProbe,
  chatworkRead,
  chatworkSend,
);
