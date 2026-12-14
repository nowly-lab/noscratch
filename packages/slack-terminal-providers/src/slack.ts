// Adapted from OpenTabs plugins/slack/slack-api.ts and tools/read-thread.ts.
// MIT; revision and complete notice in ../THIRD_PARTY_LICENSES.txt.
import { z } from 'zod';
import {
  assertTarget,
  makePlugin,
  messageSchema,
  selectionSchema,
  targetSchema,
  type Selection,
  type Target,
  type Read,
  type Output,
  type Send,
  type SendFiles,
  type ToolContext,
  type Sent,
} from './contracts.js';
const bootSchema = z.object({ api_token: z.string().startsWith('xoxc-'), team_id: z.string().regex(/^T[A-Z0-9]+$/) });
function auth() {
  if (location.protocol !== 'https:' || !/(^|\.)slack\.com$/.test(location.hostname)) throw Error('TARGET_MISMATCH');
  const urlTeam = location.pathname.match(/^\/client\/(T[A-Z0-9]+)(?:\/|$)/)?.[1];
  const direct = bootSchema.safeParse(Reflect.get(globalThis, 'boot_data'));
  const ts = z
    .object({
      boot_data: bootSchema.optional(),
      model: z.object({ api_token: z.string(), team: z.object({ id: z.string() }) }).optional(),
    })
    .safeParse(Reflect.get(globalThis, 'TS'));
  let boot = direct.success ? direct.data : ts.success ? ts.data.boot_data : undefined;
  if (!boot && ts.success && ts.data.model)
    boot = bootSchema.parse({ api_token: ts.data.model.api_token, team_id: ts.data.model.team.id });
  if (!boot && urlTeam)
    for (const key of ['localConfig_v2', 'localConfig_v3']) {
      try {
        const data = z
          .object({ teams: z.record(z.string(), z.object({ token: z.string() })) })
          .parse(JSON.parse(localStorage.getItem(key) || '{}'));
        const team = data.teams[urlTeam];
        if (team) {
          boot = bootSchema.parse({ api_token: team.token, team_id: urlTeam });
          break;
        }
      } catch {
        /* unsupported hydration is not another workspace */
      }
    }
  if (!boot || (urlTeam && urlTeam !== boot.team_id)) throw Error('TARGET_MISMATCH');
  return boot;
}
async function api(
  method:
    | 'auth.test'
    | 'conversations.replies'
    | 'chat.postMessage'
    | 'files.getUploadURLExternal'
    | 'files.completeUploadExternal'
    | 'files.info',
  params: Record<string, string | number> = {},
) {
  const a = auth(),
    form = new URLSearchParams({
      token: a.api_token,
      _x_team_id: a.team_id,
      _x_reason: 'api_call',
      _x_mode: 'online',
      _x_sonic: 'true',
      _x_app_name: 'client',
    });
  for (const [key, value] of Object.entries(params)) form.set(key, String(value));
  const response = await fetch(`${location.origin}/api/${method}`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw Error('PROVIDER_READ_FAILED');
  const json = await response.json();
  if (!z.object({ ok: z.literal(true) }).safeParse(json).success) throw Error('PROVIDER_READ_FAILED');
  return json;
}
function verifySelection(selection: Selection) {
  const rows = [
    ...document.querySelectorAll('[data-message-id], .c-message_kit__message, .c-virtual_list__item[data-item-key]'),
  ];
  const timestamp = (row: Element) => {
    // Threads list keys can contain the root timestamp before the selected
    // reply timestamp. The timestamp link identifies the actual message;
    // headings/loading/footer rows have keys too, but no such link.
    const packed = row.querySelector('a.c-timestamp[href],a[data-ts][href]')?.getAttribute('href')
      ?.match(/\/p(\d{10,16})(\d{6})(?:\?|$)/);
    if (packed) return `${packed[1]}.${packed[2]}`;
    return [row.getAttribute('data-ts'), row.getAttribute('data-message-id'), row.getAttribute('data-item-key')]
      .find((value) => value?.match(/\d{10,16}\.\d{6}/))
      ?.match(/\d{10,16}\.\d{6}/)?.[0];
  };
  const messageLink = (row: Element) => [...row.querySelectorAll('a.c-timestamp[href],a[data-ts][href]')]
    .map((a) => a.getAttribute('href') || '')
    .find((href) => href.includes('/p' + selection.messageId.replace('.', '')));
  const row = rows.find((row) => timestamp(row) === selection.messageId && messageLink(row));
  if (!row) throw Error('TARGET_MISMATCH');
  const link = messageLink(row);
  const channel =
    row.closest('[data-channel-id]')?.getAttribute('data-channel-id') ||
    link?.match(/\/archives\/([CDG][A-Z0-9]+)\//)?.[1] ||
    location.pathname.split('/')[3];
  const pane = row.closest('[data-qa="thread_view"],[data-qa="thread_panel"],.p-thread_view');
  const root = pane?.querySelector('.p-thread_view__root,[data-qa="thread_parent_message"],[data-qa="thread_root"]');
  const rootId =
    (link ? new URL(link, location.href).searchParams.get('thread_ts') : null) ||
    (root
      ? timestamp(root) || [...root.querySelectorAll('[data-message-id],[data-item-key]')].map(timestamp).find(Boolean)
      : null) ||
    selection.messageId;
  if (channel !== selection.conversationId || rootId !== selection.threadId) throw Error('TARGET_MISMATCH');
}
export async function slackProbe(input: Selection): Promise<Target> {
  const selection = selectionSchema.parse(input),
    before = auth(),
    href = location.href;
  verifySelection(selection);
  if (
    !/^[CDG][A-Z0-9]+$/.test(selection.conversationId) ||
    ![selection.threadId, selection.messageId].every((value) => /^\d{10,16}\.\d{6}$/.test(value))
  )
    throw Error('TARGET_MISMATCH');
  const identity = z
    .object({ team_id: z.string(), user_id: z.string().regex(/^[UW][A-Z0-9]+$/) })
    .parse(await api('auth.test'));
  verifySelection(selection);
  if (identity.team_id !== before.team_id || href !== location.href || auth().api_token !== before.api_token)
    throw Error('TARGET_MISMATCH');
  return targetSchema.parse({
    ...selection,
    provider: 'slack',
    workspaceId: identity.team_id,
    accountId: identity.user_id,
  });
}
export async function slackRead(input: Read): Promise<Output> {
  assertTarget(
    await slackProbe({
      conversationId: input.target.conversationId,
      threadId: input.target.threadId,
      messageId: input.target.messageId,
    }),
    input.target,
  );
  const href = location.href,
    token = auth().api_token;
  const page = z
    .object({
      messages: z.array(messageSchema),
      has_more: z.boolean().default(false),
      response_metadata: z.object({ next_cursor: z.string().default('') }).default({ next_cursor: '' }),
    })
    .parse(
      await api('conversations.replies', {
        channel: input.target.conversationId,
        ts: input.target.threadId,
        limit: input.limit,
        ...(input.cursor ? { cursor: input.cursor } : {}),
      }),
    );
  if (href !== location.href || token !== auth().api_token) throw Error('TARGET_MISMATCH');
  return { ...page, completeness: page.has_more ? 'partial' : 'complete', attachments: 'unsupported' };
}
export async function slackSend(input: Send): Promise<Sent> {
  const token = auth().api_token;
  assertTarget(
    await slackProbe({
      conversationId: input.target.conversationId,
      threadId: input.target.threadId,
      messageId: input.target.messageId,
    }),
    input.target,
  );
  if (token !== auth().api_token) throw Error('TARGET_MISMATCH');
  // One dispatch only. A transport failure is ambiguous; callers must never retry it.
  const result = z
    .object({ channel: z.string(), ts: z.string().min(1) })
    .parse(
      await api('chat.postMessage', {
        channel: input.target.conversationId,
        thread_ts: input.target.threadId,
        text: input.text,
      }),
    );
  if (result.channel !== input.target.conversationId) throw Error('OUTCOME_UNKNOWN');
  return { messageId: result.ts };
}
async function bound(target: Send['target']) {
  const token = auth().api_token;
  assertTarget(
    await slackProbe({ conversationId: target.conversationId, threadId: target.threadId, messageId: target.messageId }),
    target,
  );
  if (token !== auth().api_token) throw Error('TARGET_MISMATCH');
}
export async function slackFilesReady(input: Read): Promise<{ ready: true }> {
  await bound(input.target);
  return { ready: true };
}
const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');
async function decode(file: SendFiles['files'][number]): Promise<Uint8Array<ArrayBuffer>> {
  const binary = atob(file.data);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  if (bytes.length !== file.size || hex(await crypto.subtle.digest('SHA-256', bytes)) !== file.sha256) throw Error('UPLOAD_FAILED');
  return bytes;
}
// Upload each file, then share them with the text as one reply. Until
// files.completeUploadExternal is sent nothing is visible to anyone (UPLOAD_FAILED: not sent);
// that call is made once and never retried, so a failure there is OUTCOME_UNKNOWN.
// Margin before the Mac app's deadline in which the files are no longer shared.
const SHARE_MARGIN_MS = 5000;
export async function slackSendFiles(input: SendFiles, context: ToolContext = {}): Promise<Sent> {
  await bound(input.target);
  const uploaded: { id: string; title: string }[] = [];
  try {
    for (const file of input.files) {
      const bytes = await decode(file);
      const slot = z
        .object({ upload_url: z.string().startsWith('https://files.slack.com/'), file_id: z.string().min(1) })
        .parse(await api('files.getUploadURLExternal', { filename: file.name, length: bytes.length }));
      const response = await fetch(slot.upload_url, { method: 'POST', body: new Blob([bytes]), signal: AbortSignal.timeout(60000) });
      if (!response.ok) throw Error('UPLOAD_FAILED');
      uploaded.push({ id: slot.file_id, title: file.name });
    }
  } catch {
    throw Error('UPLOAD_FAILED');
  }
  // Too late: the Mac app has stopped waiting and reported the outcome as unknown. Uploaded but
  // unshared files are not posted anywhere, so stopping here posts nothing.
  if (context.expiresAt !== undefined && Date.now() > context.expiresAt - SHARE_MARGIN_MS) throw Error('UPLOAD_FAILED');
  try {
    await api('files.completeUploadExternal', {
      files: JSON.stringify(uploaded),
      channel_id: input.target.conversationId,
      thread_ts: input.target.threadId,
      ...(input.text.trim() ? { initial_comment: input.text } : {}),
    });
  } catch {
    throw Error('OUTCOME_UNKNOWN');
  }
  // The reply's ts appears in the file's shares shortly after; the file id stands in until then.
  const first = uploaded[0]!.id;
  const share = z.object({ ts: z.string().min(1), thread_ts: z.string().optional() });
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const info = z
        .object({ file: z.object({ shares: z.record(z.string(), z.record(z.string(), z.array(share))).default({}) }) })
        .parse(await api('files.info', { file: first }));
      const found = Object.values(info.file.shares)
        .flatMap(byChannel => byChannel[input.target.conversationId] ?? [])
        .find(entry => entry.thread_ts === input.target.threadId);
      if (found) return { messageId: found.ts };
    } catch {
      /* the send already happened; only the reply id is unknown */
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  return { messageId: first };
}
export const slackPlugin = makePlugin('slack', ['https://*.slack.com/*'], slackProbe, slackRead, slackSend, {
  send: slackSendFiles,
  ready: slackFilesReady,
});
