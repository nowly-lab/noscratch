import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { z } from 'zod';
import { ReplyContext } from '@slack-terminal/runtime/reply-contracts';
import { replyPrompt } from '@slack-terminal/runtime/replies';
import { contentScriptSource, contentScriptManifest } from '../../browser-extension/terminal/content-scripts.cjs';
import { callable, globalValue, instance, shape, toCallable } from './helpers/typed-loaders-a.cjs';

// teams.live.com/v2 as observed on 2026-11-11 (structure only).
const chat = '19:abcdef0123456789@thread.v2';
const mri = '8:live:.cid.0123456789abcdef';
const page = (account = mri, selected = chat) =>
  `<button data-tid="me-control-avatar-trigger"><span data-tid="me-control-avatar"><img src="https://teams.live.com/api/mt/beta/users/${encodeURIComponent(account)}/profilepicturev2?displayname=M"></span></button>` +
  `<div role="tree"><div role="treeitem" data-item-type="chat" tabindex="0" data-tabster="{&quot;observed&quot;:{&quot;names&quot;:[&quot;${selected}&quot;,&quot;LeftRailSelectedItem&quot;]}}"></div></div>` +
  `<div data-tid="chat-title">企画チーム</div>` +
  `<div data-tid="message-pane-layout">` +
  `<div data-tid="chat-pane-item"><span data-tid="message-author-name">B</span><div data-tid="chat-pane-message" role="group" data-mid="1794398500000"><div id="content-1794398500000">前のメッセージ</div></div></div>` +
  `<div data-tid="chat-pane-item"><span data-tid="message-author-name">A</span><div data-tid="chat-pane-message" role="group" data-mid="1794398590778"><div id="content-1794398590778">選んだメッセージ</div></div></div>` +
  `<div data-tid="chat-pane-item"><span data-tid="message-author-name">Me</span><div data-tid="chat-pane-message" role="group" data-mid="1326008426208636414"><div id="content-1326008426208636414">送信中</div></div></div>` +
  `<button name="send" data-tid="sendMessageCommands-send" data-track-thread-id="${chat}"></button></div>`;
const Capture = z.object({ rows: z.string(), capture: callable, identity: callable, read: callable });
const Captured = z.looseObject({ accountId: z.unknown(), messages: z.array(z.looseObject({ ts: z.string() })), completeness: z.unknown(), messageTs: z.unknown(), threadTs: z.unknown(), channelId: z.unknown(), workspaceId: z.unknown(), workspaceName: z.unknown() });

test('Teams capture binds account and open chat, keeps visible history, rejects a chat switch', async t => {
  const { Window } = await import('happy-dom');
  const w = new Window({ url: 'https://teams.live.com/v2/' });
  t.after(() => w.happyDOM.close());
  Object.defineProperty(w, 'crypto', { value: webcrypto });
  Object.assign(w, { TextEncoder });
  w.document.body.innerHTML = page();
  w.eval(contentScriptSource('teams-context.js'));
  const a = shape(Capture, globalValue(w, 'teamsReplyCapture'));
  const rows = [...w.document.querySelectorAll(a.rows)];
  assert.equal(rows.filter(row => a.read(row)).length, 2, 'a message still showing its client id gets no reply button');
  const row = instance(w.document.querySelector('[data-mid="1794398590778"]'), w.Element);
  const raw = await a.capture(row, () => true);
  assert.equal(ReplyContext.safeParse(raw).success, true);
  const c = shape(Captured, raw);
  assert.equal(c.accountId, mri);
  assert.equal(c.channelId, chat);
  assert.equal(c.threadTs, chat);
  assert.equal(c.messageTs, '1794398590778');
  assert.deepEqual(Array.from(c.messages, m => m.ts), ['1794398590778', '1794398500000']);
  assert.equal(c.completeness, 'partial');
  assert.equal(c.workspaceName, 'Teams · 企画チーム');
  const p = replyPrompt(ReplyContext.parse(raw));
  assert.match(p, /teams__send_message/);
  assert.match(p, /引用せず/);
  assert.doesNotMatch(p, /全員に返信|slack__send_message|gmail__send_message/);
  await assert.rejects(Promise.resolve(a.capture(row, () => false)));
  w.document.body.innerHTML = page(mri, '19:other@thread.v2');
  const moved = instance(w.document.querySelector('[data-mid="1794398590778"]'), w.Element);
  await assert.rejects(Promise.resolve(a.capture(moved, () => true)), 'the left rail and the Send button must name the same chat');
});

test('Teams pages get the content scripts in the top frame only', () => {
  const entry = contentScriptManifest.find(s => (s.matches as readonly string[]).includes('https://teams.live.com/*'));
  assert.ok(entry, 'teams.live.com has a content script entry');
  assert.deepEqual([...entry.js], ['teams-context.js', 'reply-preparation.js', 'inline-panels.js', 'content.js']);
});

test('Teams shows the reply button and opens a Teams session', async t => {
  const { Window } = await import('happy-dom');
  const w = new Window({ url: 'https://teams.live.com/v2/' });
  t.after(() => w.happyDOM.close());
  Object.defineProperty(w, 'crypto', { value: webcrypto });
  Object.assign(w, { TextEncoder });
  const listen = w.HTMLElement.prototype.addEventListener, clicks = new WeakMap<object, Parameters<typeof listen>[1]>();
  w.HTMLElement.prototype.addEventListener = function (type, fn, ...rest) { if (type === 'click') clicks.set(this, fn); return listen.call(this, type, fn, ...rest); };
  w.document.body.innerHTML = page();
  const Sent = z.looseObject({ type: z.string(), context: z.looseObject({ provider: z.string().optional() }).optional() }), sent: z.infer<typeof Sent>[] = [];
  Object.assign(w, { chrome: { runtime: { id: 'owned', onMessage: { addListener() {} }, getURL: (p: string) => 'chrome-extension://owned/' + p, sendMessage: async (raw: object) => {
    const m = Sent.parse(raw); sent.push(m);
    if (m.type === 'setup:reply') return { status: 'ready' };
    if (m.type === 'inline:list') return [];
    if (m.type === 'reply:capture') return { captureId: 'capture' };
    if (m.type === 'inline:open') return { status: 'ready', key: 'teams-key', sessionId: 's0', generation: 'g0' };
    return { status: 'closed' };
  } } } });
  for (const name of ['teams-context.js', 'reply-preparation.js', 'inline-panels.js', 'content.js'] as const) w.eval(contentScriptSource(name));
  const row = instance(w.document.querySelector('[data-mid="1794398590778"]'), w.Element);
  for (let i = 0; i < 50 && !row.querySelector('[data-slack-codex-reply]'); i++) await new Promise(r => setTimeout(r, 10));
  const button = instance(row.querySelector('[data-slack-codex-reply]'), w.Element);
  assert.equal(w.document.querySelector('[data-mid="1326008426208636414"] [data-slack-codex-reply]'), null);
  const handler = clicks.get(button);
  assert.ok(handler, 'reply button has a click handler');
  await toCallable(handler)({ isTrusted: true, stopPropagation() {} });
  assert.equal(sent.find(m => m.type === 'inline:open')?.context?.provider, 'teams');
});
