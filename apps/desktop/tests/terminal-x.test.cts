import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, webcrypto } from 'node:crypto';
import { z } from 'zod';
import { ReplyContext } from '@slack-terminal/runtime/reply-contracts';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { contentScriptManifest, contentScriptSource } from '../../browser-extension/terminal/content-scripts.cjs';
import { callable, globalValue, shape, toCallable } from './helpers/typed-loaders-a.cjs';

const id = '1234567890123456789012345';
const post = (postId: string, handle: string, text: string, extra = '') =>
  `<article data-testid="tweet"><div data-testid="User-Name"><a href="/${handle}">${handle}</a><a role="link" href="/${handle}/status/${postId}"><time></time></a></div><div data-testid="tweetText">${text}</div>${extra}<div role="group"><button data-testid="reply"></button></div></article>`;
const profile = '<nav><a data-testid="AppTabBar_Profile_Link" href="/Haru_Design"></a></nav>';
const composer = '<div data-testid="primaryColumn"><div class="compose"><div class="editor"><div data-testid="tweetTextarea_0">新機能のメモ</div></div><div class="toolbar"><button data-testid="tweetButtonInline">ポストする</button></div></div>';
const Adapter = z.object({ rows: z.string(), read: callable, capture: callable, identity: callable, anchor: callable, ctas: callable, prepareRows: callable });
const plain = <T,>(value: T): T => JSON.parse(JSON.stringify(value));
const Ctas = z.array(z.object({ mode: z.string(), label: z.string() }));
const Identity = z.object({ provider: z.literal('x'), workspaceId: z.string(), channelId: z.string(), threadTs: z.string(), messageTs: z.string() }).nullable();

async function page(t: TestContext, url: string, body: string) {
  const { Window } = await import('happy-dom');
  const w = new Window({ url, settings: { disableIframePageLoading: true } });
  t.after(() => w.happyDOM.close());
  Object.defineProperty(w, 'crypto', { value: webcrypto, configurable: true });
  w.document.body.innerHTML = body;
  return w;
}
async function adapterOn(w: Awaited<ReturnType<typeof page>>) {
  w.eval(contentScriptSource('x-context.js'));
  const a = shape(Adapter, globalValue(w, 'xReplyCapture'));
  a.prepareRows();
  // identity waits for the account hash computed asynchronously
  for (let i = 0; i < 20 && !shape(Identity, a.identity(w.document.querySelector(a.rows), 'reply')); i++) await new Promise(r => setTimeout(r, 5));
  return a;
}
const rowsOf = (w: Awaited<ReturnType<typeof page>>, selector: string) => [...w.document.querySelectorAll(selector)];

test('X post offers LLMでリプライ and LLMで引用; home composer offers LLMでポスト', async t => {
  const w = await page(t, 'https://x.com/home', profile + composer + post(id, 'other_user', '選んだポスト') + '</div>');
  const a = await adapterOn(w);
  const [compose, article] = rowsOf(w, a.rows);
  assert.deepEqual(plain(shape(Ctas, a.ctas(article)).map(c => [c.mode, c.label])), [['reply', 'LLMでリプライ'], ['quote', 'LLMで引用']]);
  assert.deepEqual(plain(shape(Ctas, a.ctas(compose)).map(c => [c.mode, c.label])), [['post', 'LLMでポスト']]);
  assert.deepEqual(plain(shape(Identity, a.identity(article, 'quote'))), { provider: 'x', workspaceId: shape(Identity, a.identity(article, 'quote'))?.workspaceId, channelId: id, threadTs: 'quote', messageTs: id });
  assert.match(String(shape(Identity, a.identity(article, 'reply'))?.workspaceId), /^XA[A-F0-9]{24}$/);
  assert.equal(a.identity(compose, 'reply'), null);
  assert.equal(shape(Identity, a.identity(compose, 'post'))?.channelId, 'home');
});

test('X capture keeps 25-digit ids as strings, carries mode and validates as XContext', async t => {
  const w = await page(t, `https://x.com/other_user/status/${id}`, profile + post(id, 'other_user', '選んだポスト') + post('124', 'third', '返信'));
  const a = await adapterOn(w);
  const [selected] = rowsOf(w, a.rows);
  const context = ReplyContext.parse(await a.capture(selected, () => true, undefined, 'quote'));
  assert.equal(context.provider, 'x');
  if (context.provider !== 'x') return;
  assert.equal(context.mode, 'quote');
  assert.equal(context.threadTs, 'quote');
  assert.equal(context.messageTs, id);
  assert.equal(context.accountHandle, 'Haru_Design');
  assert.equal(context.completeness, 'partial');
  assert.deepEqual(context.messages.map(m => m.ts), [id, '124']);
  assert.match(context.note, /画面に表示されているポストから2件/);
});

test('X repost and quoted card bind the outer post id', async t => {
  const w = await page(t, 'https://x.com/home', profile + post('500', 'author', '引用している', '<div role="link"><a href="/q/status/999"><time></time></a><div data-testid="tweetText">引用元</div></div>'));
  const a = await adapterOn(w);
  const [article] = rowsOf(w, a.rows);
  assert.equal(shape(Identity, a.identity(article, 'reply'))?.messageTs, '500');
  const context = ReplyContext.parse(await a.capture(article, () => true, undefined, 'reply'));
  assert.deepEqual(context.messages.map(m => [m.ts, m.text]), [['500', '引用している']]);
});

test('X post capture carries memo and no messages', async t => {
  const w = await page(t, 'https://x.com/home', profile + composer + '</div>');
  const a = await adapterOn(w);
  const [compose] = rowsOf(w, a.rows);
  const context = ReplyContext.parse(await a.capture(compose, () => true, undefined, 'post'));
  assert.equal(context.provider === 'x' && context.memo, '新機能のメモ');
  assert.equal(context.messages.length, 0);
  assert.equal(context.channelId, 'home');
});

test('X without profile link shows no buttons and capture fails in Japanese', async t => {
  const w = await page(t, 'https://x.com/home', post(id, 'other_user', '選んだポスト'));
  w.eval(contentScriptSource('x-context.js'));
  const a = shape(Adapter, globalValue(w, 'xReplyCapture'));
  a.prepareRows();
  const [article] = rowsOf(w, a.rows);
  assert.equal(a.read(article), null);
  assert.equal(a.identity(article, 'reply'), null);
  await assert.rejects(Promise.resolve(a.capture(article, () => true, undefined, 'reply')), /Xのアカウント/);
});

type Page = Awaited<ReturnType<typeof page>>;
type Listener = Parameters<Page['HTMLElement']['prototype']['addEventListener']>[1];
const Sent = z.looseObject({ type: z.string(), context: z.looseObject({ threadTs: z.string() }).optional() });
// Starts the real inline controller on an X page and records clicks and opened modes.
async function panels(t: TestContext, w: Page, adapter: object) {
  const clicks = new WeakMap<object, Listener>();
  const listen = w.HTMLElement.prototype.addEventListener;
  w.HTMLElement.prototype.addEventListener = function (this: InstanceType<Page['HTMLElement']>, ...params: Parameters<typeof listen>) {
    if (params[0] === 'click') clicks.set(this, params[1]);
    return listen.apply(this, params);
  };
  const opened: string[] = [];
  const send = async (raw: object) => {
    const m = shape(Sent, raw);
    if (m.type === 'setup:reply') return { status: 'ready' };
    if (m.type === 'inline:list') return [];
    if (m.type === 'reply:capture') return { captureId: randomUUID() };
    if (m.type === 'inline:open') { opened.push(m.context?.threadTs ?? ''); return { status: 'ready', key: 'k' + opened.length, token: randomUUID() }; }
    return { ok: true };
  };
  for (const name of ['reply-preparation.js', 'inline-panels.js'] as const) w.eval(contentScriptSource(name));
  const create = shape(z.object({ create: callable }), globalValue(w, 'noscratchInlinePanels')).create;
  const c = shape(z.object({ start: callable, dispose: callable }), create({ adapter: () => adapter, send, getURL: (p: string) => 'chrome-extension://owned/' + p }));
  t.after(() => c.dispose());
  await c.start();
  const click = (element: object) => toCallable(clicks.get(element))({ isTrusted: true, stopPropagation() {} });
  return { opened, click };
}

test('inline panels render one button per X mode and open separate cards for reply and quote', async t => {
  const w = await page(t, 'https://x.com/home', profile + post(id, 'other_user', '選んだポスト'));
  const h = await panels(t, w, await adapterOn(w));
  const article = w.document.querySelector('article')!;
  const buttons = [...article.querySelectorAll('[data-slack-codex-reply]')];
  // Icon buttons: X adds the mode's short word; the full name is the accessible name.
  assert.deepEqual(buttons.map(b => b.textContent), ['リプライ', '引用']);
  assert.deepEqual(buttons.map(b => b.getAttribute('aria-label')), ['LLMでリプライ', 'LLMで引用']);
  assert.equal(article.querySelectorAll('[data-noscratch-knowledge]').length, 1);
  assert.equal(buttons[0]?.parentElement, article.querySelector('[role="group"]'));
  for (const button of buttons) await h.click(button);
  assert.deepEqual([...h.opened], ['reply', 'quote']);
  assert.equal(article.querySelectorAll('[data-noscratch-inline]').length, 2);
});

test('X buttons appear on a quiet page once the account hash finishes after start', async t => {
  const w = await page(t, 'https://x.com/home', profile + post(id, 'other_user', '選んだポスト'));
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const subtle = { digest: async (algorithm: string, data: BufferSource) => { await held; return webcrypto.subtle.digest(algorithm, data); } };
  Object.defineProperty(w, 'crypto', { value: { subtle, getRandomValues: webcrypto.getRandomValues.bind(webcrypto), randomUUID: () => randomUUID() }, configurable: true });
  w.eval(contentScriptSource('x-context.js'));
  const adapter = shape(Adapter, globalValue(w, 'xReplyCapture'));
  await panels(t, w, adapter);
  const article = w.document.querySelector('article')!;
  assert.equal(article.querySelectorAll('[data-slack-codex-reply]').length, 0);
  release();
  for (let i = 0; i < 40 && article.querySelectorAll('[data-slack-codex-reply]').length < 2; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(article.querySelectorAll('[data-slack-codex-reply]').length, 2);
});

test('extension manifest injects X scripts and grants https://x.com (and no twitter.com)', () => {
  const entry = contentScriptManifest.find(e => e.matches.some(m => m === 'https://x.com/*'));
  assert.deepEqual(entry?.js, ['x-context.js', 'reply-preparation.js', 'inline-panels.js', 'content.js']);
  const build = fs.readFileSync(path.resolve(__dirname, '../build-terminal-extension.mts'), 'utf8');
  assert.match(build, /"https:\/\/mail\.google\.com\/\*", "https:\/\/x\.com\/\*", "https:\/\/teams\.live\.com\/\*"\]/);
  assert.doesNotMatch(build, /twitter\.com/);
});

test('X card mounts in the post content column, not beside it', async t => {
  const nested = `<article data-testid="tweet"><div class="row"><div class="avatar"></div><div class="content"><div data-testid="User-Name"><a href="/other_user">other_user</a><a role="link" href="/other_user/status/${id}"><time datetime="2026-11-08T00:00:25.000Z"></time></a></div><div data-testid="tweetText">選んだポスト</div><div role="group"></div></div></div></article>`;
  const w = await page(t, 'https://x.com/home', profile + nested);
  const a = await adapterOn(w);
  const article = w.document.querySelector('article')!;
  assert.equal(a.anchor(article), article.querySelector('.content'));
});
