import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import WebSocket from 'ws';
import { z } from 'zod';
import { makeRuntime, type FixtureRuntime } from './fixtures/runtime.cjs';
import { upstream, target } from './provider-harness.cjs';
import { nacl, b64, bytes, seal, open } from '../src/crypto.cjs';
import { LEGACY_EXTENSION_ID } from '../src/extension-origins.cjs';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { KNOWLEDGE_MESSAGES, createKnowledgeStore } from '../src/knowledge.cjs';
import type { ProviderSupervisor } from '../src/runtime.cjs';
import type { BoundTarget } from '../src/types.cjs';

// End to end through the running service: entries saved in a working folder are read by a reply LLM
// through the MCP gateway the runtime bound. The 0.6.11 right-click save over the bridge is refused.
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
async function bindReply(t: TestContext, rt: FixtureRuntime, endpoint: URL, tokens: string[], requestId: string, bound: BoundTarget, cwd: string) {
  const credentialRef = rt.replyBindings.registerCapture({ target: bound, tabId: 7, principal: 'owner', expiresAt: 1000 });
  const result = await rt.manager.createReplySession('panel', { op: 'create', appId: rt.instanceId, requestId, cwd, title: requestId, codexPrompt: 'draft' }, { target: bound, credentialRef }, 'owner');
  assert.equal(result.ok, true, JSON.stringify(result));
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const client = new Client({ name: requestId, version: '1' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { Authorization: `Bearer ${defined(tokens.at(-1), 'reply token')}` } } }));
  const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => JSON.parse(defined(ToolText.parse(await client.callTool({ name, arguments: args })).content[0], 'tool text').text);
  return { client, search: async () => Listed.parse(await call('knowledge__search', { limit: 50 })).entries.map(e => e.id), read: (id: string) => call('knowledge__read', { id }) };
}

// A working folder of the person's (the folder a reply or knowledge LLM runs in).
const workFolder = (t: TestContext): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-work-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

async function startRuntime(t: TestContext) {
  const h = await upstream();
  const provider: ProviderSupervisor = { ...h, start: async () => {}, stop: () => h.disconnect() };
  const tokens: string[] = [];
  const rt = await makeRuntime({ providerFactory: () => provider, spawnReply: (_prompt, options) => { tokens.push(defined(options.mcp, 'reply MCP credential').token); return { write() {}, resize() {}, kill() {}, onData() {}, onExit() {} }; } });
  t.after(() => rt.cleanup());
  const descriptor = await rt.start();
  return { rt, tokens, endpoint: new URL(defined(descriptor.mcpEndpoint, 'MCP endpoint')) };
}

test('a selection saved through the extension bridge goes to the workspace folder and is readable only by replies bound to the same provider and workspace', { timeout: 20000 }, async t => {
  const { rt, tokens, endpoint } = await startRuntime(t);
  const shared = workFolder(t);

  // 1. Both slack workspaces use one working folder (the person chose it in the panel); a selection saved over
  // the bridge goes there. A page without a workspace has no working folder and is refused.
  const device = await extensionDevice(rt);
  t.after(() => device.close());
  for (const workspaceId of [target.workspaceId, 'T999999']) {
    const set = await rt.command('panel', 'workspace-folder', { requestId: `folder-${workspaceId}`, workspace: { workspaceId, workspaceName: workspaceId }, cwd: shared }, 'owner');
    assert.equal(set.ok, true, JSON.stringify(set));
  }
  const store = createKnowledgeStore({ folder: shared });
  const save = async (requestId: string, provider: 'slack' | 'gmail', workspaceId: string, text: string) =>
    (await store.save({ provider, workspaceId, text, sourceUrl: `https://example.invalid/${requestId}`, sourceTitle: requestId })).entry.id;
  const own = await save('own', 'slack', target.workspaceId, 'リリース手順\n1. タグを打つ');
  const sameIdOtherProvider = await save('gmail-same-id', 'gmail', target.workspaceId, '別サービスの本文');
  const otherWorkspace = await save('other-workspace', 'slack', 'T999999', '別ワークスペースの本文');
  // The 0.6.11 right-click save is refused with an update request, and writes nothing.
  assert.equal(Failed.parse(await device.request({ op: 'knowledge-save', requestId: 'legacy', knowledge: { provider: 'slack', workspaceId: target.workspaceId, text: '古い保存', sourceUrl: 'https://example.invalid/legacy', sourceTitle: 'legacy' } })).code, 'EXTENSION_UPDATE_REQUIRED');
  assert.equal(createKnowledgeStore({ folder: shared }).search({ limit: 50 }).length, 3);
  assert.equal(fs.existsSync(path.join(rt.profile, 'knowledge')), false, 'nothing is saved in the profile');

  // 2. Replies bound by the runtime in that folder, each with its own MCP credential.
  const bind = (requestId: string, bound: BoundTarget, cwd = shared) => bindReply(t, rt, endpoint, tokens, requestId, bound, cwd);
  const notFound = { ok: false, code: 'KNOWLEDGE_NOT_FOUND', message: KNOWLEDGE_MESSAGES.KNOWLEDGE_NOT_FOUND };

  const matching = await bind('matching', target);
  assert.ok((await matching.client.listTools()).tools.some(tool => tool.name === 'knowledge__search'));
  assert.deepEqual(await matching.search(), [own]);
  assert.equal(Read.parse(await matching.read(own)).entry.text, 'リリース手順\n1. タグを打つ');
  for (const id of [sameIdOtherProvider, otherWorkspace]) assert.deepEqual(Failed.parse(await matching.read(id)), notFound);

  // Same workspace string, another provider: sees only its own provider's entry.
  const gmail = await bind('gmail', { ...target, provider: 'gmail' });
  assert.deepEqual(await gmail.search(), [sameIdOtherProvider]);
  assert.deepEqual(Failed.parse(await gmail.read(own)), notFound);

  // Another workspace of the same provider.
  const other = await bind('other', { ...target, workspaceId: 'T999999' });
  assert.deepEqual(await other.search(), [otherWorkspace]);
  assert.deepEqual(Failed.parse(await other.read(own)), notFound);

  // The same workspace in another working folder sees that folder's knowledge only.
  const moved = await bind('moved', target, workFolder(t));
  assert.deepEqual(await moved.search(), []);
  assert.deepEqual(Failed.parse(await moved.read(own)), notFound);

  // A binding whose workspace is not a knowledge workspace id sees nothing at all.
  const invalid = await bind('invalid', { ...target, workspaceId: 'not-a-workspace' });
  assert.deepEqual(await invalid.search(), []);
  assert.deepEqual(Failed.parse(await invalid.read(own)), notFound);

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
  const folder = workFolder(t);
  const started = await rt.manager.createReplySession('panel', { op: 'create', appId: rt.instanceId, requestId: 'knowledge', cwd: folder, title: 'ナレッジ · Acme', codexPrompt: 'notes' }, { target, credentialRef, tabId: 7, knowledge: source }, 'owner');
  const session = started.ok && started.value && 'id' in started.value ? started.value : assert.fail(JSON.stringify(started));
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const client = new Client({ name: 'knowledge', version: '1' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { Authorization: `Bearer ${defined(tokens.at(-1), 'knowledge token')}` } } }));
  const names = (await client.listTools()).tools.map(tool => tool.name);
  assert.ok(names.includes('knowledge__save'));
  assert.ok(!names.includes('slack__send_message'));
  const store = createKnowledgeStore({ folder });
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
  assert.equal(fs.existsSync(path.join(rt.profile, 'knowledge')), false, 'nothing is saved in the profile');
  assert.match(fs.readFileSync(path.join(folder, 'knowledge', 'index.md'), 'utf8'), /リリース手順/);
  const reply = await bindReply(t, rt, endpoint, tokens, 'reply', target, folder);
  assert.deepEqual(await reply.search(), [defined(entry, 'saved entry').id]);
  assert.ok(!(await reply.client.listTools()).tools.some(tool => tool.name === 'knowledge__save'));
});
