import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { z } from 'zod';
import type { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js' with { 'resolution-mode': 'import' };
import { upstream, target, supervised } from './provider-harness.cjs';
import { createReplyBindings } from '../src/reply-bindings.cjs';
import { createOperationLedger } from '../src/operation-ledger.cjs';
import type { PendingSend, ReplyBinding } from '../src/types.cjs';
import type { DispatchCall } from '../src/provider-dispatch.cjs';
import type { GatewayPending, McpGatewayOptions } from '../src/mcp-gateway.mjs' with { 'resolution-mode': 'import' };
import { createAttachments, type PendingAttachment } from '../src/attachments.cjs';
import { createKnowledgeStore, knowledgeDirectory, knowledgeStores, KNOWLEDGE_MESSAGES } from '../src/knowledge.cjs';
import type { KnowledgeDraft } from '../src/knowledge-contracts.cjs';
// The harness is a provider double without lifecycle; delegate lazily so tests may swap its connect.
const ToolText = z.looseObject({ content: z.array(z.looseObject({ type: z.string(), text: z.string() })).min(1) });
const ToolFlags = z.looseObject({ isError: z.boolean().optional() });
const Coded = z.looseObject({ code: z.string() });
const BoundArguments = z.looseObject({ __slackTerminal: z.looseObject({ connectionId: z.string(), tabId: z.number() }) });
const resultCode = (result: object): string => {
  const [first] = ToolText.parse(result).content;
  if (!first) throw Error('Missing tool result content');
  return Coded.parse(JSON.parse(first.text)).code;
};
const isError = (result: object): boolean | undefined => ToolFlags.parse(result).isError;
const Operation = z.looseObject({
  security: z.array(z.record(z.string(), z.array(z.string()))),
  responses: z.looseObject({ '200': z.looseObject({ content: z.record(z.string(), z.looseObject({})) }) }),
  parameters: z.array(z.looseObject({ name: z.string(), required: z.boolean().optional() })),
});
const Specs = z.looseObject({
  paths: z.looseObject({
    '/mcp': z.looseObject({
      get: Operation,
      post: Operation.extend({ requestBody: z.looseObject({ required: z.boolean() }) }),
      delete: Operation,
    }),
  }),
  components: z.looseObject({ securitySchemes: z.looseObject({ replyBearer: z.looseObject({ scheme: z.string() }) }) }),
});
async function setup(t: TestContext, options: Pick<McpGatewayOptions, 'pending' | 'attachments' | 'replyFolder' | 'knowledge' | 'knowledgeSession'> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-sdk-'));
  const supervisor = await upstream();
  const live = new Map<string, ReplyBinding>();
  const bindings = createReplyBindings({ lookup: id => live.get(id) });
  const { createMcpGateway } = await import('../src/mcp-gateway.mjs');
  const gateway = await createMcpGateway({ supervisor: supervised(supervisor), bindings, ledger: createOperationLedger({ profile: dir }), ...options });
  const host = http.createServer((req, res) => gateway.handleHttp(req, res));
  await new Promise<void>(r => host.listen(0, '127.0.0.1', () => r()));
  const address = host.address();
  if (!address || typeof address === 'string') throw Error('Gateway host has no TCP address');
  const endpoint = `http://127.0.0.1:${address.port}/mcp`;
  const clients: McpClient[] = [];
  t.after(async () => {
    await Promise.all(clients.map(c => c.close()));
    await gateway.close();
    await supervisor.disconnect();
    await new Promise<void>(r => host.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const issue = (id: string) => {
    const credentialRef = bindings.registerCapture({
      target,
      tabId: 7,
      principal: 'user-A',
      expiresAt: Date.now() + 300000,
    });
    const binding = { sessionId: id, target, credentialRef };
    live.set(id, binding);
    return bindings.claim({ ...binding, principal: 'user-A' });
  };
  const connect = async (token: string) => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
    const client = new Client({ name: 'reply', version: '1' });
    const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    clients.push(client);
    await client.connect(transport);
    return { client, transport };
  };
  return { supervisor, bindings, gateway, endpoint, live, issue, connect };
}
test('SDK downstream stays initialized across backend restart and catalog is bound-only', async t => {
  const h = await setup(t);
  const a = h.issue('session-A');
  const { client } = await h.connect(a.token);
  assert.deepEqual(
    (await client.listTools()).tools.map(x => x.name),
    ['slack__read_thread', 'slack__send_message'],
  );
  assert.equal(isError(await client.callTool({ name: 'slack__read_thread', arguments: {} })), false);
  await h.supervisor.restart();
  assert.equal(isError(await client.callTool({ name: 'slack__read_thread', arguments: {} })), false);
  h.supervisor.setTools(['slack__read_thread', 'product_register_connection', 'slack__inspect_context']);
  assert.deepEqual(
    (await client.listTools()).tools.map(x => x.name),
    ['slack__read_thread'],
  );
});
test('every HTTP method authenticates token and session pair; revocation and server restart fail closed', async t => {
  const h = await setup(t);
  const a = h.issue('session-A'),
    b = h.issue('session-B');
  const { transport } = await h.connect(a.token);
  for (const method of ['GET', 'DELETE', 'POST']) {
    const res = await fetch(h.endpoint, {
      method,
      headers: {
        Authorization: `Bearer ${b.token}`,
        'mcp-session-id': String(transport.sessionId),
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
      },
      ...(method === 'POST' ? { body: JSON.stringify({ jsonrpc: '2.0', method: 'ping', id: 7 }) } : {}),
    });
    assert.equal(res.status, 403);
  }
  h.live.delete('session-A');
  assert.equal((await fetch(h.endpoint, { headers: { Authorization: `Bearer ${a.token}` } })).status, 401);
  await h.gateway.close();
  assert.equal(h.bindings.resolve(b.token), null);
});
test('capture reference is principal-bound, expires, and is single-use', () => {
  let now = 100;
  const live = new Map<string, ReplyBinding>();
  const registry = createReplyBindings({ now: () => now, lookup: id => live.get(id) });
  const ref = registry.registerCapture({ target, tabId: 7, principal: 'owner', expiresAt: 200 });
  assert.throws(
    () => registry.claim({ sessionId: 's', target, credentialRef: ref, principal: 'other' }),
    /TARGET_MISMATCH/,
  );
  const b = { sessionId: 's', target, credentialRef: ref };
  live.set('s', b);
  const credential = registry.claim({ ...b, principal: 'owner' });
  assert.ok(registry.resolve(credential.token));
  assert.throws(() => registry.claim({ ...b, principal: 'owner' }), /CAPTURE_USED/);
  credential.dispose();
  assert.equal(registry.resolve(credential.token), null);
  const ref2 = registry.registerCapture({ target, tabId: 7, principal: 'owner', expiresAt: 200 });
  now = 201;
  assert.throws(() => registry.claim({ ...b, credentialRef: ref2, principal: 'owner' }), /CAPTURE_EXPIRED/);
});
const providerResult = (value: object) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });
const identity = (({ connectionId: _connectionId, ...rest }) => rest)(target);
test('restartAndAmbiguousTarget: SDK accepted send disconnect never replays; same client reads replacement', async t => {
  const h = await setup(t);
  const auth = h.issue('session-A');
  const { client } = await h.connect(auth.token);
  let accepted = () => {};
  const ready = new Promise<void>(r => (accepted = r));
  h.supervisor.setHandler(async call => {
    if (call.name.endsWith('inspect_context')) return providerResult(identity);
    accepted();
    return new Promise<never>(() => {});
  });
  const args = { name: 'slack__send_message', arguments: { operationId: 'sdk-operation', text: 'draft' } };
  const pending = client.callTool(args);
  await ready;
  await h.supervisor.disconnect();
  assert.equal(resultCode(await pending), 'OUTCOME_UNKNOWN');
  await h.supervisor.restart();
  assert.equal(resultCode(await client.callTool(args)), 'OUTCOME_UNKNOWN');
  assert.equal(h.supervisor.calls.filter(c => c.name === 'slack__send_message').length, 1);
  assert.equal(
    resultCode(
      await client.callTool({
        name: 'slack__send_message',
        arguments: { ...args.arguments, target: { ...target, accountId: 'other' } },
      }),
    ),
    'TARGET_MISMATCH',
  );
  h.supervisor.setHandler(null);
  assert.equal(isError(await client.callTool({ name: 'slack__read_thread', arguments: {} })), false);
  for (const call of h.supervisor.calls) {
    const bound = BoundArguments.parse(call.arguments).__slackTerminal;
    assert.equal(bound.connectionId, 'profile-A');
    assert.equal(bound.tabId, 7);
  }
});
test('SDK SSE progress and catalog notifications cross gateway; cancellation stops pending upstream', async t => {
  const h = await setup(t);
  const { client } = await h.connect(h.issue('session-A').token);
  let progressSeen = () => {}, cancelled = () => {}, changed = () => {};
  const progress = new Promise<void>(r => (progressSeen = r)),
    aborted = new Promise<void>(r => (cancelled = r)),
    catalog = new Promise<void>(r => (changed = r));
  const { ToolListChangedNotificationSchema } = await import('@modelcontextprotocol/sdk/types.js');
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => changed());
  h.supervisor.setHandler(async (call, extra) => {
    if (call.name.endsWith('inspect_context')) return providerResult(identity);
    extra.signal.addEventListener('abort', () => cancelled(), { once: true });
    const progressToken = call._meta?.progressToken;
    if (progressToken === undefined) throw Error('Missing progress token');
    await extra.sendNotification({
      method: 'notifications/progress',
      params: { progressToken, progress: 1, total: 2 },
    });
    return new Promise<never>(() => {});
  });
  const controller = new AbortController();
  const pending = client.callTool({ name: 'slack__read_thread', arguments: {} }, undefined, {
    signal: controller.signal,
    onprogress: value => {
      assert.equal(value.progress, 1);
      progressSeen();
    },
  });
  await progress;
  controller.abort();
  await assert.rejects(pending);
  await aborted;
  await h.supervisor.restart();
  await catalog;
});
test('old bearer rejected by newly constructed server and malformed/foreign-origin requests have no effects', async t => {
  const old = await setup(t);
  const token = old.issue('old-session').token;
  await old.gateway.close();
  const fresh = await setup(t);
  assert.equal((await fetch(fresh.endpoint, { headers: { Authorization: `Bearer ${token}` } })).status, 401);
  const auth = fresh.issue('fresh-session');
  assert.equal(
    (
      await fetch(fresh.endpoint, {
        method: 'POST',
        headers: { Authorization: `Bearer ${auth.token}`, Origin: 'https://evil.example' },
        body: '{}',
      })
    ).status,
    403,
  );
  const invalid = await fetch(fresh.endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${auth.token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: 'not-json',
  });
  assert.equal(invalid.status, 400);
  assert.equal(fresh.supervisor.calls.length, 0);
});
test('registered HTTP methods have bearer and SDK payload OpenAPI contracts', async () => {
  const { createMcpHttpApp, mcpDocumentation } = await import('../src/mcp-gateway.mjs');
  const { generateSpecs } = await import('hono-openapi');
  const specs = Specs.parse(await generateSpecs(createMcpHttpApp(async () => {}), { documentation: mcpDocumentation }));
  for (const method of ['get', 'post', 'delete'] as const) {
    const operation = specs.paths['/mcp'][method];
    assert.deepEqual(operation.security, [{ replyBearer: [] }]);
    assert.ok(operation.responses['200'].content['text/event-stream']);
    assert.ok(operation.parameters.some(p => p.name === 'Authorization' && p.required));
  }
  assert.equal(specs.paths['/mcp'].post.requestBody.required, true);
  assert.equal(specs.components.securitySchemes.replyBearer.scheme, 'bearer');
});
test('gateway close prevents a delayed healthy connection from reattaching upstream notifications', {
  timeout: 5000,
}, async t => {
  const h = await setup(t);
  const original = h.supervisor.connect;
  let release = () => {},
    entered = () => {},
    installs = 0;
  const pending = new Promise<void>(resolve => (entered = resolve));
  h.supervisor.connect = async () => {
    const connection = await original();
    const install = connection.client.setNotificationHandler.bind(connection.client);
    connection.client.setNotificationHandler = (schema, handler) => {
      installs++;
      return install(schema, handler);
    };
    entered();
    await new Promise<void>(resolve => (release = resolve));
    return connection;
  };
  await h.supervisor.restart();
  await pending;
  await h.gateway.close();
  release();
  await new Promise<void>(resolve => setImmediate(() => resolve()));
  assert.equal(installs, 0);
});

test('reply popup tool is no longer exposed or callable',async t=>{
 const h=await setup(t),a=h.issue('session-A'),{client}=await h.connect(a.token);
 assert(!(await client.listTools()).tools.some(tool=>tool.name==='noscratch__present_replies'));
 const result=await client.callTool({name:'noscratch__present_replies',arguments:{format:'noscratch.reply.v1',replies:[]}});assert.equal(isError(result),true);
});
test('provider tools run against the rebound tab', () => {
  const live = new Map<string, ReplyBinding & { tabId?: number }>();
  const registry = createReplyBindings({ lookup: id => live.get(id) });
  const ref = registry.registerCapture({ target, tabId: 7, principal: 'owner', expiresAt: Date.now() + 1000 });
  const b = { sessionId: 's', target, credentialRef: ref };
  live.set('s', { ...b, tabId: 7 });
  const credential = registry.claim({ ...b, principal: 'owner' });
  assert.equal(registry.resolve(credential.token)?.tabId, 7);
  live.set('s', { ...b, tabId: 9 });
  assert.equal(registry.resolve(credential.token)?.tabId, 9);
});
function pendingDouble() {
  const offers: DispatchCall[] = [];
  const pending: GatewayPending = {
    offer(call, provider, files = []): PendingSend {
      offers.push(call);
      offered.push(files);
      return { sendId: 'send-1', sessionId: call.binding.sessionId, provider, toolName: call.toolName, text: String(call.arguments.text), maxLength: 40000, state: 'waiting', createdAt: 0, attachments: [], maxAttachments: 10, maxAttachmentBytes: 1 };
    },
  };
  const offered: PendingAttachment[][] = [];
  return { offers, offered, pending };
}
test('mutation tool returns awaiting_user_confirmation without calling the provider', async t => {
  const p = pendingDouble();
  const h = await setup(t, { pending: p.pending });
  const { client } = await h.connect(h.issue('session-A').token);
  const result = await client.callTool({ name: 'slack__send_message', arguments: { operationId: 'llm-operation', text: 'draft' } });
  assert.equal(isError(result), false);
  const [first] = ToolText.parse(result).content;
  assert.deepEqual(JSON.parse(first?.text ?? 'null'), {
    status: 'awaiting_user_confirmation',
    message: '利用者が Noscratch アプリで「送信」を押すまで送られません。同じ内容を再送しないでください。',
  });
  assert.equal(p.offers.length, 1);
  assert.equal(p.offers[0]?.binding.sessionId, 'session-A');
  assert.equal(p.offers[0]?.arguments.text, 'draft');
  assert.equal(h.supervisor.calls.length, 0);
  assert.equal(isError(await client.callTool({ name: 'slack__send_message', arguments: { text: '' } })), true);
  assert.equal(p.offers.length, 1);
});
test('read tools still dispatch directly', async t => {
  const p = pendingDouble();
  const h = await setup(t, { pending: p.pending });
  const { client } = await h.connect(h.issue('session-A').token);
  assert.equal(isError(await client.callTool({ name: 'slack__read_thread', arguments: {} })), false);
  assert.ok(h.supervisor.calls.some(c => c.name === 'slack__read_thread'));
  assert.equal(p.offers.length, 0);
});

test('the LLM attaches files from its reply folder; hidden or outside files are refused with the reason', async t => {
  const reply = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-reply-')));
  fs.writeFileSync(path.join(reply, 'report.txt'), 'report');
  fs.writeFileSync(path.join(reply, '.env'), 'TOKEN=1');
  t.after(() => fs.rmSync(reply, { recursive: true, force: true }));
  const p = pendingDouble();
  const h = await setup(t, { pending: p.pending, attachments: createAttachments({ newId: () => 'file-1' }), replyFolder: () => reply });
  const { client } = await h.connect(h.issue('session-A').token);
  const ok = await client.callTool({ name: 'slack__send_message', arguments: { operationId: 'op-1', text: 'draft', attachments: ['report.txt'] } });
  assert.equal(isError(ok), false);
  assert.deepEqual(p.offers[0]?.arguments, { text: 'draft' });
  assert.deepEqual(p.offered[0]?.map(file => [file.name, file.source, file.path]), [['report.txt', 'llm', path.join(reply, 'report.txt')]]);
  for (const [name, code] of [['.env', 'ATTACHMENT_HIDDEN_PATH'], ['../x.txt', 'ATTACHMENT_OUTSIDE_REPLY_FOLDER'], ['missing.txt', 'ATTACHMENT_NOT_FOUND']]) {
    const refused = await client.callTool({ name: 'slack__send_message', arguments: { operationId: 'op-2', text: 'draft', attachments: [name] } });
    assert.equal(isError(refused), true);
    assert.equal(resultCode(refused), code);
  }
  assert.equal(p.offers.length, 1);
});
test('the LLM cannot call the file tools itself', async t => {
  const p = pendingDouble();
  const h = await setup(t, { pending: p.pending });
  const { client } = await h.connect(h.issue('session-A').token);
  for (const name of ['slack__send_files', 'slack__files_ready']) {
    const result = await client.callTool({ name, arguments: { text: 'x', files: [{ name: 'a', size: 1, sha256: 'a'.repeat(64), data: 'YQ==' }] } });
    assert.equal(isError(result), true);
  }
  assert.equal(h.supervisor.calls.length, 0);
  assert.equal(p.offers.length, 0);
});

// Saved knowledge as the reply LLM sees it: only entries saved from the reply's own provider and
// workspace, marked as untrusted material, with failures as fixed codes and messages.
const KnowledgeList = z.strictObject({ ok: z.literal(true), note: z.string().min(1), entries: z.array(z.strictObject({ id: z.string(), title: z.string(), summary: z.string(), sourceTitle: z.string(), sourceUrl: z.string(), savedAt: z.string(), chars: z.number() })) });
const KnowledgeRead = z.strictObject({ ok: z.literal(true), note: z.string().min(1), entry: z.strictObject({ id: z.string(), title: z.string(), sourceTitle: z.string(), sourceUrl: z.string(), savedAt: z.string(), text: z.string() }) });
const KnowledgeFailed = z.strictObject({ ok: z.literal(false), code: z.string(), message: z.string() });
const toolJson = (result: object): unknown => {
  const [first] = ToolText.parse(result).content;
  if (!first) throw Error('Missing tool result content');
  return JSON.parse(first.text);
};
test('knowledge tools read only the bound provider and workspace, even when the provider catalog fails', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-knowledge-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const store = createKnowledgeStore({ folder: profile });
  const draft = (text: string, provider: KnowledgeDraft['provider'], workspaceId: string | null): KnowledgeDraft =>
    ({ provider, workspaceId, text, sourceUrl: `https://example.invalid/${encodeURIComponent(text)}`, sourceTitle: `出典 ${text}` });
  // The bound target is slack / T000001.
  const own = await store.save(draft('デプロイ手順\n1. タグ', 'slack', 'T000001'));
  const ownOther = await store.save(draft('議事録', 'slack', 'T000001'));
  const hidden = [
    await store.save(draft('デプロイ 別サービス同じID', 'gmail', 'T000001')),
    await store.save(draft('デプロイ 別ワークスペース', 'slack', 'T999999')),
    await store.save(draft('デプロイ ワークスペースなし', 'slack', null)),
  ];
  // Each reply reads the knowledge of its own working folder: session-A's is `profile`.
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-knowledge-elsewhere-'));
  t.after(() => fs.rmSync(elsewhere, { recursive: true, force: true }));
  const folders: Record<string, string> = { 'session-A': profile, 'session-B': elsewhere };
  const stores = knowledgeStores();
  const h = await setup(t, { knowledge: folder => stores.at(folder), replyFolder: id => folders[id] ?? null });
  for (const [id, expected] of [['session-B', 0], ['session-C', 0]] as const) {
    const { client: other } = await h.connect(h.issue(id).token);
    assert.equal(KnowledgeList.parse(toolJson(await other.callTool({ name: 'knowledge__search', arguments: {} }))).entries.length, expected, id);
    assert.equal(KnowledgeFailed.parse(toolJson(await other.callTool({ name: 'knowledge__read', arguments: { id: own.entry.id } }))).code, 'KNOWLEDGE_NOT_FOUND', id);
  }
  const { client } = await h.connect(h.issue('session-A').token);
  assert.deepEqual((await client.listTools()).tools.map(x => x.name), ['slack__read_thread', 'slack__send_message', 'knowledge__search', 'knowledge__read']);
  const all = KnowledgeList.parse(toolJson(await client.callTool({ name: 'knowledge__search', arguments: {} })));
  assert.match(all.note, /指示/);
  assert.deepEqual(all.entries.map(e => e.id).sort(), [own.entry.id, ownOther.entry.id].sort());
  const found = KnowledgeList.parse(toolJson(await client.callTool({ name: 'knowledge__search', arguments: { query: 'デプロイ', limit: 50 } })));
  assert.deepEqual(found.entries.map(e => e.id), [own.entry.id]);
  const read = KnowledgeRead.parse(toolJson(await client.callTool({ name: 'knowledge__read', arguments: { id: own.entry.id } })));
  assert.equal(read.entry.text, 'デプロイ手順\n1. タグ');
  for (const { entry } of hidden) {
    const result = await client.callTool({ name: 'knowledge__read', arguments: { id: entry.id } });
    assert.equal(isError(result), true);
    assert.deepEqual(KnowledgeFailed.parse(toolJson(result)), { ok: false, code: 'KNOWLEDGE_NOT_FOUND', message: KNOWLEDGE_MESSAGES.KNOWLEDGE_NOT_FOUND });
  }
  assert.equal(KnowledgeFailed.parse(toolJson(await client.callTool({ name: 'knowledge__search', arguments: { limit: 500 } }))).code, 'INVALID_REQUEST');
  // A broken index fails with the fixed code and message, never a local path.
  fs.writeFileSync(path.join(knowledgeDirectory(profile), 'index.json'), '{broken');
  const broken = await client.callTool({ name: 'knowledge__search', arguments: {} });
  assert.deepEqual(KnowledgeFailed.parse(toolJson(broken)), { ok: false, code: 'KNOWLEDGE_INVALID', message: KNOWLEDGE_MESSAGES.KNOWLEDGE_INVALID });
  assert.equal(JSON.stringify(broken).includes(profile), false);
  // The provider is unreachable: its tools disappear, the knowledge tools stay.
  h.supervisor.connect = async () => { throw Error('provider down'); };
  assert.deepEqual((await client.listTools()).tools.map(x => x.name), ['knowledge__search', 'knowledge__read']);
});

// The bookmark's LLM: no send tools, one save tool whose call waits for 「保存」 in the Mac app.
test('a knowledge session lists knowledge__save instead of send tools, and its save only waits for 保存', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-knowledge-save-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const p = pendingDouble();
  const h = await setup(t, { pending: p.pending, knowledge: folder => createKnowledgeStore({ folder }), replyFolder: () => profile, knowledgeSession: id => id === 'knowledge-A' });
  const { client } = await h.connect(h.issue('knowledge-A').token);
  assert.deepEqual((await client.listTools()).tools.map(x => x.name), ['slack__read_thread', 'knowledge__search', 'knowledge__read', 'knowledge__save']);
  const refused = await client.callTool({ name: 'slack__send_message', arguments: { operationId: 'o', text: 'draft' } });
  assert.equal(isError(refused), true);
  assert.equal(resultCode(refused), 'CAPABILITY_UNAVAILABLE');
  assert.equal(p.offers.length, 0);
  const saved = await client.callTool({ name: 'knowledge__save', arguments: { operationId: 'o', text: '見出し\n要点と補足' } });
  assert.equal(isError(saved), false);
  const [first] = ToolText.parse(saved).content;
  assert.match(first?.text ?? '', /「保存」/);
  assert.equal(p.offers.length, 1);
  assert.equal(p.offers[0]?.toolName, 'knowledge__save');
  assert.equal(p.offers[0]?.arguments.text, '見出し\n要点と補足');
  assert.deepEqual(p.offered[0], []);
  for (const args of [{ text: ' ' }, { text: 'x'.repeat(32001) }, { text: 'x', attachments: ['a.txt'] }])
    assert.equal(isError(await client.callTool({ name: 'knowledge__save', arguments: args })), true);
  assert.equal(p.offers.length, 1);
  assert.equal(h.supervisor.calls.length, 0);
});
test('a reply session neither lists nor calls knowledge__save', async t => {
  const p = pendingDouble();
  const h = await setup(t, { pending: p.pending, knowledgeSession: () => false });
  const { client } = await h.connect(h.issue('session-A').token);
  assert.ok(!(await client.listTools()).tools.some(x => x.name === 'knowledge__save'));
  assert.equal(isError(await client.callTool({ name: 'knowledge__save', arguments: { text: 'x' } })), true);
  assert.equal(p.offers.length, 0);
});
