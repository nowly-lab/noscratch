import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { once } from 'node:events';
import { ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { WebSocket } from 'ws';
import { allowedExtensionIds, extensionIdForPath, unpackedExtensionPath } from '../src/extension-origins.cjs';
import { z } from 'zod';
import type { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js' with { 'resolution-mode': 'import' };
import { createBrowserSupervisor, type BrowserSupervisorOptions, type BridgeClient, type Clock } from '../src/browser-supervisor.cjs';
import { createRuntime } from '../src/runtime.cjs';
import { upstream, target, type Upstream } from './provider-harness.cjs';
import type { ProviderStatus, ToolResult } from '../src/provider-client.cjs';
import type { McpCredential } from '../src/types.cjs';
const BridgeDescriptor = z.looseObject({ instanceId: z.string(), generation: z.string(), extensionIds: z.array(z.string()) });
const ExecuteMessage = z.looseObject({ type: z.literal('execute'), id: z.string(), tabId: z.number(), arguments: z.record(z.string(), z.json()) });
const firstText = (result: ToolResult): string | undefined => result.content?.[0]?.text;
// A ChildProcess that is never spawned: the supervisor reads pid, stdio[3]/[4], kill and exit.
class FakeChild extends ChildProcess {
  override pid: number;
  override stdio: [null, null, null, PassThrough, PassThrough] = [null, null, null, new PassThrough(), new PassThrough()];
  override killed = false;
  descriptor: z.infer<typeof BridgeDescriptor>;
  constructor(pid: number, descriptor: z.infer<typeof BridgeDescriptor>) {
    super();
    this.pid = pid;
    this.descriptor = descriptor;
  }
  override kill(): boolean {
    this.killed = true;
    this.emit('exit', 0);
    return true;
  }
}
type FakeClient = BridgeClient & { closed?: boolean };
type HarnessOptions = { ready?: boolean; healthDelay?: number; clientFactory?: BrowserSupervisorOptions['clientFactory'] };
function harness(t: TestContext, { ready = true, healthDelay = 0, clientFactory }: HarnessOptions = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-opentabs-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const children: FakeChild[] = [],
    health: { url: string; options: { headers: Record<string, string>; signal: AbortSignal } }[] = [],
    clients: FakeClient[] = [];
  let healthy = true,
    extensionConnected = false;
  const clock: Clock = { setTimeout, clearTimeout };
  const supervisor = createBrowserSupervisor({
    profile,
    nodePath: process.execPath,
    entrypoint: '/packaged/index.js',
    clock,
    readyTimeoutMs: 20,
    stopTimeoutMs: 10,
    spawn(file, args, options) {
      assert.equal(file, process.execPath);
      assert.deepEqual(args, ['/packaged/index.js']);
      const env = options.env;
      if (!env) throw Error('Bridge spawn has no environment');
      assert.equal(Object.keys(env).some(key=>key.startsWith('OPENTABS')), false);
      assert.equal(env.HOST, '127.0.0.1');
      assert.equal(env.PORT, '0');
      const descriptorFile = env.SLACK_TERMINAL_BRIDGE_DESCRIPTOR;
      if (!descriptorFile) throw Error('Bridge spawn has no descriptor');
      const descriptor = BridgeDescriptor.parse(JSON.parse(fs.readFileSync(descriptorFile, 'utf8')));
      // The child runs with HOME set to its private config folder, so the service
      // passes the extension IDs computed from the real user home.
      assert.notEqual(env.HOME, os.homedir());
      assert.deepEqual(descriptor.extensionIds, allowedExtensionIds());
      assert.ok(descriptor.extensionIds.includes(extensionIdForPath(unpackedExtensionPath(os.homedir()))));
      const child = new FakeChild(100 + children.length, descriptor);
      child.stdio[4].on('finish', () => child.emit('exit', 0));
      children.push(child);
      if (ready)
        queueMicrotask(() =>
          child.stdio[3].write(
            JSON.stringify({
              type: 'slack-terminal-ready',
              productId: 'slack-terminal',
              protocolVersion: 2,
              instanceId: descriptor.instanceId,
              generation: descriptor.generation,
              pid: child.pid,
              origin: 'http://127.0.0.1:32123',
            }) + '\n',
          ),
        );
      return child;
    },
    fetch: async (url, options) => {
      health.push({ url, options });
      if (healthDelay) await new Promise(resolve => setTimeout(resolve, healthDelay));
      const latest = children.at(-1);
      if (!latest) throw Error('Health checked before spawn');
      const d = latest.descriptor;
      return {
        ok: healthy,
        status: healthy ? 200 : 503,
        json: async () => ({
          productId: 'slack-terminal',
          protocolVersion: 2,
          instanceId: d.instanceId,
          generation: d.generation,
          pid: latest.pid,
          extensionConnected,
        }),
      };
    },
    clientFactory:
      clientFactory ||
      (async () => {
        const client: FakeClient = {
          close: async () => {
            client.closed = true;
          },
          callTool: async () => ({ content: [{ type: 'text', text: '{}' }] }),
          listTools: async () => ({ tools: [] }),
        };
        clients.push(client);
        return client;
      }),
  });
  t.after(() => supervisor.stop());
  return {
    supervisor,
    children,
    health,
    clients,
    setExtensionConnected(value: boolean) {
      extensionConnected = value;
    },
    profile,
    unhealthy: () => {
      healthy = false;
    },
    clock,
  };
}
test('concurrent starts own one child; identity health and listener readiness differ from extension readiness; stop only its handle', async (t) => {
  const h = harness(t);
  await Promise.all([h.supervisor.start(), h.supervisor.start()]);
  assert.equal(h.children.length, 1);
  const first = await h.supervisor.connect();
  assert.ok(first.generation);
  assert.equal(first.client, h.clients[0]);
  assert.equal(h.supervisor.status().extensionConnected, false);
  assert.equal(h.supervisor.status().state, 'ready');
  await h.supervisor.stop();
  assert.equal(h.children[0].stdio[4].writableEnded, true);
  assert.equal(h.clients[0].closed, true);
});
test('ready timeout fails closed without adopting personal port or global CLI', async (t) => {
  const h = harness(t, { ready: false });
  await assert.rejects(h.supervisor.start(), /READY_TIMEOUT/);
  assert.equal(h.health.length, 0);
  assert.equal(h.children.length, 1);
});
test('connect rechecks identity after wake and refuses unhealthy child', async (t) => {
  const h = harness(t);
  await h.supervisor.start();
  h.unhealthy();
  await assert.rejects(h.supervisor.connect(), { code: 'CAPTURE_UNAVAILABLE' });
});
test('abnormal exits restart with 1/2/4 second backoff and new generation then fail after three retries', async (t) => {
  const h = harness(t);
  const pending: { fn: () => void; ms: number; timer: ReturnType<typeof setTimeout> }[] = [];
  h.clock.setTimeout = (fn, ms) => {
    // An inert real timer handle; the test fires callbacks itself.
    const timer = setTimeout(() => {}, 0);
    clearTimeout(timer);
    pending.push({ fn, ms, timer });
    return timer;
  };
  h.clock.clearTimeout = (id) => {
    const i = pending.findIndex((p) => p.timer === id);
    if (i >= 0) pending.splice(i, 1);
  };
  await h.supervisor.start();
  let generation = h.supervisor.status().generation;
  for (const delay of [1000, 2000, 4000]) {
    h.children.at(-1)?.emit('exit', 1);
    const retry = pending.findLast((p) => p.ms === delay);
    assert.ok(retry);
    retry.fn();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.notEqual(h.supervisor.status().generation, generation);
    generation = h.supervisor.status().generation;
  }
  h.children.at(-1)?.emit('exit', 1);
  assert.equal(h.supervisor.status().state, 'failed');
  assert.equal(h.children.length, 4);
});
test('packaged real child loads independent provider catalog and registration, and control EOF stops its listener', async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'product-child-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const root = path.resolve(__dirname, '../../..');
  const supervisor = createBrowserSupervisor({
    profile,
    nodePath: process.execPath,
    entrypoint: path.join(root, 'packages/slack-terminal-runtime/src/browser-bridge.cjs'),
  });
  t.after(() => supervisor.stop());
  await supervisor.start();
  const { client, generation } = await supervisor.connect();
  const list = await client.listTools();
  assert.deepEqual(list.tools.map((t) => t.name).sort(), [
    'chatwork__inspect_context',
    'chatwork__read_messages',
    'chatwork__send_message',
    'gmail__inspect_context',
    'gmail__read_messages',
    'gmail__send_message',
    'product_register_connection',
    'slack__files_ready',
    'slack__inspect_context',
    'slack__read_thread',
    'slack__send_files',
    'slack__send_message',
    'teams__inspect_context',
    'teams__read_messages',
    'teams__send_message',
    'x__inspect_context',
    'x__open_composer',
    'x__read_posts',
  ]);
  const registration = await supervisor.registerConnection({ connectionId: 'fixture-profile', secret: 'b'.repeat(64) });
  assert.equal(registration.generation, generation);
  assert.match(registration.wsUrl, /^ws:\/\/127\.0\.0\.1:/);
  for (const [connectionId, childGeneration, code] of [
    ['fixture-profile', generation, 'NOT_READY'],
    ['foreign-profile', generation, 'TARGET_MISMATCH'],
    ['fixture-profile', 'stale-generation', 'TARGET_MISMATCH'],
  ] as const) {
    const unavailable = await client.callTool({
      name: 'slack__inspect_context',
      arguments: {
        conversationId: 'C123456',
        threadId: '1700000000.000001',
        messageId: '1700000000.000001',
        __slackTerminal: { connectionId, tabId: 7, generation: childGeneration },
      },
    });
    assert.equal(unavailable.isError, true);
    assert.equal(firstText(unavailable), code);
  }

  const sockets: WebSocket[] = [];
  t.after(() => sockets.forEach((socket) => socket.terminate()));
  const calls: { connectionId: string; params: z.infer<typeof ExecuteMessage> }[] = [];
  for (const connectionId of ['fixture-profile', 'fixture-other']) {
    const record = await supervisor.registerConnection({ connectionId, secret: 'b'.repeat(64) });
    const socket = new WebSocket(record.wsUrl, ['slack-terminal', 'b'.repeat(64), connectionId, generation], {
      origin: 'chrome-extension://pjkdpflanamfnnagnjidmjgnlmflhpgn',
    });
    sockets.push(socket);
    await once(socket, 'open');
    socket.on('message', (bytes) => {
      const parsed = ExecuteMessage.safeParse(JSON.parse(bytes.toString()));
      if (parsed.success) {
        const message = parsed.data;
        calls.push({ connectionId, params: message });
        socket.send(
          JSON.stringify({
            id: message.id,
            result: {
              ...{
                provider: 'slack',
                workspaceId: 'T123456',
                accountId: 'U123456',
                conversationId: 'C123456',
                threadId: '1700000000.000001',
                messageId: '1700000000.000001',
              },
            },
          }),
        );
      }
    });

  }
  const exact = await client.callTool({
    name: 'slack__inspect_context',
    arguments: {
      conversationId: 'C123456',
      threadId: '1700000000.000001',
      messageId: '1700000000.000001',
      __slackTerminal: { connectionId: 'fixture-other', tabId: 7, generation },
    },
  });
  assert.notEqual(exact.isError, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].connectionId, 'fixture-other');
  assert.equal(calls[0].params.tabId, 7);
  assert.equal(calls[0].params.arguments.__slackTerminal, undefined);
  const invalidSend = await client.callTool({ name: 'slack__send_message', arguments: {} });
  assert.equal(invalidSend.isError, true);
  assert.equal(calls.length, 1);
  const denied = await client.callTool({
    name: 'product_register_connection',
    arguments: { connectionId: 'forged', secret: 'c'.repeat(64), generation: 'stale' },
  });
  assert.equal(denied.isError, true);
  const broad = await client.callTool({ name: 'browser_execute_script', arguments: {} });
  assert.equal(broad.isError, true);
  const unbound = await client.callTool({
    name: 'slack__inspect_context',
    arguments: { conversationId: 'C123456', threadId: '1700000000.000001', messageId: '1700000000.000001' },
  });
  assert.equal(unbound.isError, true);
  await supervisor.stop();
  await assert.rejects(fetch(registration.wsUrl.replace('ws:', 'http:').replace('/ws', '/health')));
});
test('foreign identity is refused even when the owned listener answers successfully', async (t) => {
  const h = harness(t);
  await h.supervisor.start();
  h.children[0].descriptor.generation = 'foreign';
  await assert.rejects(h.supervisor.connect(), { code: 'TARGET_MISMATCH' });
  assert.equal(h.children.length, 1);
});
test('stop during readiness cancels start and never publishes a late ready child', async (t) => {
  const h = harness(t, { ready: false });
  const starting = h.supervisor.start();
  const rejection = assert.rejects(starting, /STOPPED/);
  await h.supervisor.stop();
  await rejection;
  assert.equal(h.supervisor.status().state, 'stopped');
  assert.equal(h.children[0].stdio[4].writableEnded, true);
});
test('real runtime/supervisor/gateway settles idle health and preserves transitions and downstream client across restart', {
  timeout: 5000,
}, async t => {
  const upstreams: Upstream[] = [];
  const h = harness(t, {
    healthDelay: 1,
    clientFactory: async () => {
      const fixture = await upstream();
      upstreams.push(fixture);
      return (await fixture.connect()).client;
    },
  });
  let mcp: McpCredential | undefined,
    killed = 0;
  const runtime = await createRuntime({
    profile: h.profile,
    staticRoot: h.profile,
    defaultCwd: h.profile,
    providerFactory: () => h.supervisor,
    spawnPty() {
      throw Error('unexpected shell');
    },
    spawnReply: (_prompt, options) => {
      mcp = options.mcp;
      return {
        write() {},
        resize() {},
        kill() {
          killed++;
        },
        onData() {},
        onExit() {},
      };
    },
  });
  let client: McpClient | undefined;
  t.after(async () => {
    await client?.close();
    await runtime.stop();
    await Promise.all(upstreams.map(f => f.disconnect()));
  });
  const states: ProviderStatus[] = [];
  h.supervisor.subscribeStatus(state => states.push(state));
  await runtime.start();
  // One bounded idle window reproduces the previous perpetual health feedback.
  const idleCount = h.health.length;
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(h.health.length, idleCount, 'idle health calls must settle without user commands');
  assert.equal(idleCount, 2, 'one startup health and one initial gateway observation');
  const credentialRef = runtime.replyBindings.registerCapture({
    target,
    tabId: 7,
    principal: 'owner',
    expiresAt: Date.now() + 300000,
  });
  const created = await runtime.manager.createReplySession(
    'client',
    {
      op: 'create',
      appId: runtime.instanceId,
      requestId: 'reply',
      cwd: h.profile,
      title: 'reply',
      codexPrompt: 'draft',
    },
    { target, credentialRef },
    'owner',
  );
  assert.equal(created.ok, true);
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const { ToolListChangedNotificationSchema } = await import('@modelcontextprotocol/sdk/types.js');
  const composition = new Client({ name: 'composition', version: '1' });
  client = composition;
  // Server notifications travel on the client's standalone SSE stream, which the SDK
  // opens asynchronously after initialization; a notification sent before it exists
  // is dropped (no event store), so wait until the GET stream is actually open.
  let sseOpened = () => {};
  const sseReady = new Promise<void>(resolve => (sseOpened = resolve));
  if (!mcp) throw Error('Reply process received no MCP credential');
  const transport = new StreamableHTTPClientTransport(new URL(mcp.endpoint), {
    requestInit: { headers: { Authorization: `Bearer ${mcp.token}` } },
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      if ((init?.method ?? 'GET') === 'GET' && response.ok) sseOpened();
      return response;
    },
  });
  await composition.connect(transport);
  await sseReady;
  const sessionId = transport.sessionId;
  const nextNotice = () =>
    new Promise<void>(resolve => composition.setNotificationHandler(ToolListChangedNotificationSchema, () => resolve()));
  let notice = nextNotice();
  h.setExtensionConnected(true);
  await h.supervisor.connect();
  await notice;
  await h.supervisor.connect();
  assert.equal(states.filter(s => s.extensionConnected).length, 1, 'unchanged health does not republish readiness');
  const firstGeneration = h.supervisor.status().generation;
  await h.supervisor.stop();
  notice = nextNotice();
  await h.supervisor.start();
  await notice;
  assert.notEqual(h.supervisor.status().generation, firstGeneration);
  assert.ok(states.some(s => s.state === 'starting'));
  assert.equal(
    states.filter(s => s.state === 'ready' && s.generation !== firstGeneration).length,
    1,
    'the new generation readiness transition remains visible',
  );
  assert.equal((await composition.callTool({ name: 'slack__read_thread', arguments: {} })).isError, false);
  assert.equal(upstreams.length, 2);
  assert.equal(upstreams[0].calls.length, 0);
  assert.equal(upstreams[1].calls.length, 2);
  assert.equal(transport.sessionId, sessionId);
  assert.equal(killed, 0);
  notice = nextNotice();
  await upstreams[1].notifyToolsChanged();
  await notice;
  await runtime.stop();
  assert.equal(killed, 1);
});

test('refreshing extension IDs rewrites only the current owner descriptor, keeping its generation and private mode', async (t) => {
  const h = harness(t);
  await h.supervisor.start();
  const { generation } = await h.supervisor.connect();
  const file = path.join(h.profile, 'browser-bridge', generation, 'owner.json');
  const ids = ['c'.repeat(32), 'd'.repeat(32)];
  h.supervisor.refreshExtensionIds(ids);
  const descriptor = BridgeDescriptor.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
  assert.deepEqual(descriptor.extensionIds, ids);
  assert.equal(descriptor.generation, generation);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  h.supervisor.refreshExtensionIds(ids);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter(name => name.endsWith('.tmp')), [], 'no temp file is left behind');
  await h.supervisor.stop();
  assert.doesNotThrow(() => h.supervisor.refreshExtensionIds(ids));
});
