import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { createRequire } from 'node:module';
import ts from 'typescript';
import WebSocket from 'ws';
import { z } from 'zod';
import { makeRuntime, type FixtureRuntime } from './fixtures/runtime.cjs';
import { upstream, target } from './provider-harness.cjs';
import { nacl, b64, bytes, seal, open } from '../src/crypto.cjs';
import { LEGACY_EXTENSION_ID } from '../src/extension-origins.cjs';
import { KNOWLEDGE_MESSAGES, createKnowledgeStore, knowledgeDirectory } from '../src/knowledge.cjs';
import type { ProviderSupervisor } from '../src/runtime.cjs';
import type { BoundTarget } from '../src/types.cjs';

// End to end through the running service: the extension saves over the real sealed WebSocket
// bridge, and a reply LLM reads through the MCP gateway the runtime itself bound to its reply.
const defined = <T,>(value: T | null | undefined, what: string): T => {
  if (value === null || value === undefined) throw Error('Missing ' + what);
  return value;
};
const Frame = z.looseObject({ type: z.string(), id: z.string().optional(), challenge: z.string().optional(), response: z.unknown().optional() });
type Frame = z.infer<typeof Frame>;
const Saved = z.looseObject({ ok: z.literal(true), value: z.strictObject({ knowledge: z.looseObject({ id: z.string() }), created: z.boolean() }) });
const ToolText = z.looseObject({ isError: z.boolean().optional(), content: z.array(z.looseObject({ type: z.string(), text: z.string() })).min(1) });
const Listed = z.looseObject({ ok: z.literal(true), entries: z.array(z.looseObject({ id: z.string() })) });
const Read = z.looseObject({ ok: z.literal(true), entry: z.looseObject({ id: z.string(), text: z.string() }) });
const Failed = z.strictObject({ ok: z.literal(false), code: z.string(), message: z.string() });

// An extension-scoped device on the runtime's own terminal server, as the Chrome extension connects.
async function extensionDevice(rt: FixtureRuntime) {
  const offer = rt.server.createOffer();
  const payload = z.looseObject({ publicKey: z.string() }).parse(JSON.parse(Buffer.from(new URL(offer.url).hash.slice(1), 'base64url').toString()));
  const device = rt.server.issueExtensionDevice('owner');
  const ws = new WebSocket(defined(rt.server.status().endpoint, 'terminal endpoint'), { origin: 'chrome-extension://' + LEGACY_EXTENSION_ID });
  await once(ws, 'open');
  const keys = nacl.box.keyPair(), key = nacl.box.before(bytes(payload.publicKey, 32), keys.secretKey);
  const queued: Frame[] = [], waiters: ((frame: Frame) => void)[] = [];
  ws.on('message', (raw: WebSocket.RawData) => {
    const frame = Frame.parse(open(raw.toString(), key));
    const waiter = waiters.shift();
    if (waiter) waiter(frame); else queued.push(frame);
  });
  const next = (): Promise<Frame> => { const frame = queued.shift(); return frame ? Promise.resolve(frame) : new Promise(resolve => waiters.push(resolve)); };
  ws.send(JSON.stringify({ type: 'hello', publicKey: b64(keys.publicKey) }));
  const challenge = await next();
  ws.send(seal({ type: 'auth', challenge: challenge.challenge, deviceToken: device.token }, key));
  assert.equal((await next()).type, 'ready');
  let n = 0;
  const request = async (command: Record<string, unknown>): Promise<unknown> => {
    const id = String(++n);
    ws.send(seal({ type: 'request', n, id, command: { appId: rt.instanceId, ...command } }, key));
    for (;;) { const frame = await next(); if (frame.type === 'response' && frame.id === id) return frame.response; }
  };
  return { request, close: () => ws.close() };
}

// A reply session created by the runtime for `bound`, read through the MCP gateway with its own credential.
async function bindReply(t: TestContext, rt: FixtureRuntime, endpoint: URL, tokens: string[], requestId: string, bound: BoundTarget) {
  const credentialRef = rt.replyBindings.registerCapture({ target: bound, tabId: 7, principal: 'owner', expiresAt: 1000 });
  const result = await rt.manager.createReplySession('panel', { op: 'create', appId: rt.instanceId, requestId, cwd: rt.profile, title: requestId, codexPrompt: 'draft' }, { target: bound, credentialRef }, 'owner');
  assert.equal(result.ok, true, JSON.stringify(result));
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const client = new Client({ name: requestId, version: '1' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { Authorization: `Bearer ${defined(tokens.at(-1), 'reply token')}` } } }));
  const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => JSON.parse(defined(ToolText.parse(await client.callTool({ name, arguments: args })).content[0], 'tool text').text);
  return { client, search: async () => Listed.parse(await call('knowledge__search', { limit: 50 })).entries.map(e => e.id), read: (id: string) => call('knowledge__read', { id }) };
}

async function startRuntime(t: TestContext) {
  const h = await upstream();
  const provider: ProviderSupervisor = { ...h, start: async () => {}, stop: () => h.disconnect() };
  const tokens: string[] = [];
  const rt = await makeRuntime({ providerFactory: () => provider, spawnReply: (_prompt, options) => { tokens.push(defined(options.mcp, 'reply MCP credential').token); return { write() {}, resize() {}, kill() {}, onData() {}, onExit() {} }; } });
  t.after(() => rt.cleanup());
  const descriptor = await rt.start();
  return { rt, tokens, endpoint: new URL(defined(descriptor.mcpEndpoint, 'MCP endpoint')) };
}

test('a selection saved through the extension bridge is readable only by replies bound to the same provider and workspace', { timeout: 20000 }, async t => {
  const { rt, tokens, endpoint } = await startRuntime(t);

  // 1. The extension saves four selections over the bridge; the bound reply is slack / T000001.
  const device = await extensionDevice(rt);
  t.after(() => device.close());
  const save = async (requestId: string, provider: string, workspaceId: string | null, text: string) =>
    Saved.parse(await device.request({ op: 'knowledge-save', requestId, knowledge: { provider, workspaceId, text, sourceUrl: `https://example.invalid/${requestId}`, sourceTitle: requestId } })).value.knowledge.id;
  const own = await save('own', 'slack', target.workspaceId, 'リリース手順\n1. タグを打つ');
  const sameIdOtherProvider = await save('gmail-same-id', 'gmail', target.workspaceId, '別サービスの本文');
  const otherWorkspace = await save('other-workspace', 'slack', 'T999999', '別ワークスペースの本文');
  const noWorkspace = await save('no-workspace', 'slack', null, 'ワークスペースなしの本文');

  // 2. Replies bound by the runtime, each with its own MCP credential.
  const bind = (requestId: string, bound: BoundTarget) => bindReply(t, rt, endpoint, tokens, requestId, bound);
  const notFound = { ok: false, code: 'KNOWLEDGE_NOT_FOUND', message: KNOWLEDGE_MESSAGES.KNOWLEDGE_NOT_FOUND };

  const matching = await bind('matching', target);
  assert.ok((await matching.client.listTools()).tools.some(tool => tool.name === 'knowledge__search'));
  assert.deepEqual(await matching.search(), [own]);
  assert.equal(Read.parse(await matching.read(own)).entry.text, 'リリース手順\n1. タグを打つ');
  for (const id of [sameIdOtherProvider, otherWorkspace, noWorkspace]) assert.deepEqual(Failed.parse(await matching.read(id)), notFound);

  // Same workspace string, another provider: sees only its own provider's entry.
  const gmail = await bind('gmail', { ...target, provider: 'gmail' });
  assert.deepEqual(await gmail.search(), [sameIdOtherProvider]);
  assert.deepEqual(Failed.parse(await gmail.read(own)), notFound);

  // Another workspace of the same provider.
  const other = await bind('other', { ...target, workspaceId: 'T999999' });
  assert.deepEqual(await other.search(), [otherWorkspace]);
  assert.deepEqual(Failed.parse(await other.read(own)), notFound);

  // A binding whose workspace is not a knowledge workspace id sees nothing at all.
  const invalid = await bind('invalid', { ...target, workspaceId: 'not-a-workspace' });
  assert.deepEqual(await invalid.search(), []);
  for (const id of [own, noWorkspace]) assert.deepEqual(Failed.parse(await invalid.read(id)), notFound);

  // No credential, or an unknown one, reaches nothing.
  assert.equal((await fetch(endpoint)).status, 401);
  assert.equal((await fetch(endpoint, { headers: { Authorization: 'Bearer not-a-reply-token' } })).status, 401);
});

// The bookmark's LLM through the running service: it reads but cannot send, its knowledge__save
// waits for 保存, and the confirmed entry lands in the bound workspace with the bookmark's page as source.
test('a knowledge LLM saves only on 保存, into its own workspace, and a reply LLM then finds the entry', { timeout: 20000 }, async t => {
  const { rt, tokens, endpoint } = await startRuntime(t);
  const source = { sourceUrl: 'https://app.slack.com/client/T000001/C000001', sourceTitle: 'general - Slack' };
  const credentialRef = rt.replyBindings.registerCapture({ target, tabId: 7, principal: 'owner', expiresAt: 1000 });
  const started = await rt.manager.createReplySession('panel', { op: 'create', appId: rt.instanceId, requestId: 'knowledge', cwd: rt.profile, title: 'ナレッジ · Acme', codexPrompt: 'notes' }, { target, credentialRef, tabId: 7, knowledge: source }, 'owner');
  const session = started.ok && started.value && 'id' in started.value ? started.value : assert.fail(JSON.stringify(started));
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const client = new Client({ name: 'knowledge', version: '1' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { Authorization: `Bearer ${defined(tokens.at(-1), 'knowledge token')}` } } }));
  const names = (await client.listTools()).tools.map(tool => tool.name);
  assert.ok(names.includes('knowledge__save'));
  assert.ok(!names.includes('slack__send_message'));
  const store = createKnowledgeStore({ profile: rt.profile });
  assert.equal(ToolText.parse(await client.callTool({ name: 'knowledge__save', arguments: { operationId: 'o', text: 'リリース手順\n補足: 金曜は避ける' } })).isError, false);
  assert.deepEqual(store.search({}), [], 'nothing is saved before 保存');
  const listed = rt.replyControl.list();
  const waiting = listed.ok && listed.value && 'pending' in listed.value ? listed.value.pending : [];
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0]?.maxLength, 32000);
  assert.deepEqual(await rt.replyControl.confirm({ sessionId: session.id, sendId: defined(waiting[0], 'waiting save').sendId, text: 'リリース手順\n補足: 金曜は避ける' }), { ok: true, value: null });
  const [entry] = store.search({});
  assert.equal(entry?.provider, 'slack');
  assert.equal(entry?.workspaceId, target.workspaceId);
  assert.equal(entry?.sourceUrl, source.sourceUrl);
  assert.equal(entry?.sourceTitle, source.sourceTitle);
  const reply = await bindReply(t, rt, endpoint, tokens, 'reply', target);
  assert.deepEqual(await reply.search(), [defined(entry, 'saved entry').id]);
  assert.ok(!(await reply.client.listTools()).tools.some(tool => tool.name === 'knowledge__save'));
});

// The extension's own capture module (apps/browser-extension/terminal/knowledge-capture.ts), as the
// worker uses it, transpiled here because this package's tests hold the runtime and the MCP client.
type Click = { menuItemId: string; selectionText: string; frameId: number };
type Tab = { id: number; url: string; title: string };
type CaptureApi = { install(): Promise<void>; clicked(info: Click, tab: Tab): Promise<void> };
type Injection = { target: { tabId: number; frameIds: number[] }; func: (...args: string[]) => object | void; args?: string[] };
type PageIo = { read(tabId: number): Promise<object | null>; notify(tabId: number, tone: string, title: string, detail: string): Promise<void> };
type Menus = { update(id: string, props: object): Promise<void>; create(item: { id: string }): Promise<void> };
type Listen<L> = { addListener(listener: L): void };
const fn = <T,>() => z.custom<T>(value => typeof value === 'function');
const Extension = z.object({
  KNOWLEDGE_MENU_ID: z.string(),
  createKnowledgeCapture: fn<(deps: PageIo & { menus: Menus; request(command: Record<string, unknown>): Promise<unknown>; report(code: string): void }) => CaptureApi>(),
  knowledgeScripting: fn<(scripting: { executeScript(injection: Injection): Promise<{ result?: unknown }[]> }) => PageIo>(),
  registerKnowledgeMenu: fn<(events: { onInstalled: Listen<() => void>; onStartup: Listen<() => void>; onClicked: Listen<(info: Click, tab: Tab) => void> }, capture: CaptureApi, report: (code: string) => void) => void>(),
});
function loadExtensionCapture() {
  const file = path.resolve(__dirname, '../../../apps/browser-extension/terminal/knowledge-capture.ts');
  const output = ts.transpileModule(fs.readFileSync(file, 'utf8'), { fileName: file, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  const record: { exports: Record<string, unknown> } = { exports: {} };
  vm.compileFunction(output, ['exports', 'require', 'module'], { filename: file })(record.exports, createRequire(__filename), record);
  return Extension.parse(record.exports);
}
const Toast = z.object({ title: z.string(), detail: z.string() });

// A synthetic page: Chrome serializes the injected function and runs it in the tab; here its source
// runs in a separate VM context that holds only the page's globals (selection, URL, site adapter, DOM).
function syntheticPage(page: { hostname: string; selection: string; adapter: string; workspaceId: string | null }) {
  const toasts: z.infer<typeof Toast>[] = [];
  const element = () => {
    const node = { textContent: '', children: [] as { textContent: string }[], style: {}, setAttribute() {}, remove() {}, append(...nodes: { textContent: string }[]) { node.children.push(...nodes); } };
    return node;
  };
  const context = vm.createContext({
    location: { hostname: page.hostname },
    getSelection: () => ({ toString: () => page.selection }),
    [page.adapter]: { knowledgeWorkspace: async () => page.workspaceId },
    document: { getElementById: () => null, createElement: element, body: { append: (box: ReturnType<typeof element>) => { toasts.push(Toast.parse({ title: box.children[0]?.textContent, detail: box.children[1]?.textContent })); } } },
    setTimeout: () => 0,
  });
  const scripting = {
    executeScript: async (injection: Injection) => {
      assert.deepEqual(injection.target.frameIds, [0]);
      const result: unknown = await vm.runInContext(`(${injection.func.toString()})(...${JSON.stringify(injection.args ?? [])})`, context);
      return [{ result }];
    },
  };
  return { scripting, toasts };
}

test('worker to store: menu clicks save through the bridge; replies see only their own workspace; unscoped saves stay offline', { timeout: 20000 }, async t => {
  const ext = loadExtensionCapture();
  const { rt, tokens, endpoint } = await startRuntime(t);
  const device = await extensionDevice(rt);
  t.after(() => device.close());

  // One worker per page; each wired exactly as worker.ts wires it, its request on the sealed bridge.
  const reports: string[] = [];
  const worker = (page: Parameters<typeof syntheticPage>[0]) => {
    const p = syntheticPage(page);
    const items = new Map<string, object>();
    const menus = {
      update: async (id: string, props: object) => { if (!items.has(id)) throw Error(`Cannot find menu item with id ${id}`); items.set(id, props); },
      create: async (item: { id: string }) => { items.set(item.id, item); },
    };
    const capture = ext.createKnowledgeCapture({ menus, request: command => device.request(command), ...ext.knowledgeScripting(p.scripting), report: code => { reports.push(code); } });
    const listeners: ((info: Click, tab: Tab) => void)[] = [];
    const none = { addListener() {} };
    ext.registerKnowledgeMenu({ onInstalled: none, onStartup: none, onClicked: { addListener: listener => { listeners.push(listener); } } }, capture, code => { reports.push(code); });
    const click = async (menuText: string, url: string, title: string) => {
      const before = p.toasts.length;
      for (const listener of listeners) listener({ menuItemId: ext.KNOWLEDGE_MENU_ID, selectionText: menuText, frameId: 0 }, { id: 7, url, title });
      for (let i = 0; i < 400 && p.toasts.length === before; i++) await new Promise(resolve => setTimeout(resolve, 5));
      return defined(p.toasts.at(-1), 'notice on the page');
    };
    return { click, items };
  };

  const slack = worker({ hostname: 'app.slack.com', selection: 'リリース手順\n1. タグを打つ\n2. 告知する', adapter: 'slackReplyCapture', workspaceId: target.workspaceId });
  const slackUrl = `https://app.slack.com/client/${target.workspaceId}/C000001`;
  assert.deepEqual(await slack.click('リリース手順 1. タグを打つ 2. 告知する', slackUrl, 'general - Slack'), { title: 'ナレッジに保存しました', detail: 'リリース手順' });
  assert.deepEqual(await slack.click('リリース手順 1. タグを打つ 2. 告知する', slackUrl, 'general - Slack'), { title: '保存済みのナレッジです', detail: 'リリース手順' });
  assert.deepEqual([...slack.items.keys()], [ext.KNOWLEDGE_MENU_ID], 'the worker registered its menu');

  const chatwork = worker({ hostname: 'www.chatwork.com', selection: '議事録', adapter: 'chatworkReplyCapture', workspaceId: 'CW900000001' });
  assert.deepEqual(await chatwork.click('議事録', 'https://www.chatwork.com/#!rid900000001', 'Chatwork'), { title: 'ナレッジに保存しました', detail: '議事録' });

  // Signed out (no identity on the page): saved unscoped, and the notice says replies cannot use it.
  const signedOut = worker({ hostname: 'app.slack.com', selection: '署名なしのメモ', adapter: 'slackReplyCapture', workspaceId: null });
  assert.deepEqual(await signedOut.click('署名なしのメモ', 'https://app.slack.com/client/', 'Slack'), { title: '保存しました（返信中の LLM からは使えません。CLI から読めます）', detail: '署名なしのメモ' });
  assert.deepEqual(reports, [], 'nothing unexpected happened');

  // The store on disk: one index, one detail file per entry, line breaks kept.
  const store = createKnowledgeStore({ profile: rt.profile });
  const all = store.search({ limit: 50 });
  assert.equal(all.length, 3);
  const bySource = (provider: string, workspaceId: string | null) => defined(all.find(e => e.provider === provider && e.workspaceId === workspaceId), `${provider}/${workspaceId}`);
  const slackEntry = bySource('slack', target.workspaceId), chatworkEntry = bySource('chatwork', 'CW900000001'), unscoped = bySource('slack', null);
  const directory = knowledgeDirectory(rt.profile);
  assert.ok(fs.existsSync(path.join(directory, 'index.json')));
  for (const entry of all) assert.ok(fs.existsSync(path.join(directory, entry.file)), entry.file);
  assert.match(fs.readFileSync(path.join(directory, slackEntry.file), 'utf8'), /リリース手順\n1\. タグを打つ\n2\. 告知する/);
  assert.equal(slackEntry.sourceUrl, slackUrl);

  // Replies bound by the runtime read only their own provider and workspace.
  const notFound = { ok: false, code: 'KNOWLEDGE_NOT_FOUND', message: KNOWLEDGE_MESSAGES.KNOWLEDGE_NOT_FOUND };
  const slackReply = await bindReply(t, rt, endpoint, tokens, 'slack-reply', target);
  assert.deepEqual(await slackReply.search(), [slackEntry.id]);
  assert.equal(Read.parse(await slackReply.read(slackEntry.id)).entry.text, 'リリース手順\n1. タグを打つ\n2. 告知する');
  for (const id of [chatworkEntry.id, unscoped.id]) assert.deepEqual(Failed.parse(await slackReply.read(id)), notFound);
  const chatworkReply = await bindReply(t, rt, endpoint, tokens, 'chatwork-reply', { ...target, provider: 'chatwork', workspaceId: 'CW900000001' });
  assert.deepEqual(await chatworkReply.search(), [chatworkEntry.id]);
  for (const id of [slackEntry.id, unscoped.id]) assert.deepEqual(Failed.parse(await chatworkReply.read(id)), notFound);

  // The unscoped save is still there offline (what the CLI reads), and no reply can reach it.
  assert.equal(store.read(unscoped.id).text, '署名なしのメモ');
});
