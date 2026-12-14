import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import { ChildProcess, type SpawnOptions } from 'node:child_process';
import { webcrypto, randomUUID } from 'node:crypto';
import { once, EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { PassThrough } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import type { Window as HappyWindow, HTMLElement as HappyHTMLElement, TEventListener } from 'happy-dom';
import { contentScriptSource } from '../../browser-extension/terminal/content-scripts.cjs';
import { makeRuntime } from '../../../packages/slack-terminal-runtime/tests/fixtures/runtime.cjs';
import { upstream } from '../../../packages/slack-terminal-runtime/tests/provider-harness.cjs';
import { bridgeRequest } from '../../../packages/slack-terminal-runtime/src/bridge-client.cjs';
import { createNativeHost } from '../../../packages/slack-terminal-runtime/src/native-host.cjs';
import { nacl, b64 } from '../../../packages/slack-terminal-runtime/src/crypto.cjs';
import { createBrowserSupervisor, type BrowserSupervisor } from '../../../packages/slack-terminal-runtime/src/browser-supervisor.cjs';
import type { Descriptor } from '../../../packages/slack-terminal-runtime/src/runtime.cjs';
import { isRecord } from './helpers/transpiled-module.cjs';

const context = {
  workspaceId: 'T123456',
  workspaceName: 'Test',
  channelId: 'C123456',
  threadTs: '1234567890.123456',
  messageTs: '1234567890.123456',
  messages: [{ ts: '1234567890.123456', author: 'a', text: 'hello' }],
  completeness: 'complete',
  note: '',
};

// Messages the content scripts send through the fake chrome.runtime are untrusted page data.
const ContentMessage = z.looseObject({ type: z.string(), panelId: z.unknown().optional(), context: z.unknown().optional() });
type ContentMessage = z.infer<typeof ContentMessage>;
type Send = (message: ContentMessage, w: HappyWindow) => Promise<unknown>;
// The inline-panel controller's capture state, as read back from the content script.
const CaptureState = z.looseObject({
  status: z.unknown().optional(),
  id: z.unknown().optional(),
  issuedAt: z.unknown().optional(),
  captureId: z.unknown().optional(),
  context: z.unknown().optional(),
  message: z.string().optional(),
});
type CaptureState = z.infer<typeof CaptureState>;
type ThreadRequest = { workspaceId: string; channelId: string; threadTs: string; messageTs: string };
type InlinePanels = { create: (deps: unknown) => unknown };
type CaptureController = { captureState(): unknown };
const BridgeBootstrap = z.looseObject({
  instanceId: z.string(),
  endpoint: z.string(),
  publicKey: z.string(),
  connectionId: z.string(),
  secret: z.string(),
  deviceToken: z.string(),
});
const StartedSession = z.looseObject({ id: z.unknown().optional() });
const BridgeOwnerFile = z.looseObject({ instanceId: z.unknown().optional() });

function isInlinePanels(value: unknown): value is InlinePanels {
  return isRecord(value) && typeof value.create === 'function';
}
function isCaptureController(value: unknown): value is CaptureController {
  return isRecord(value) && typeof value.captureState === 'function';
}
function threadContext(response: unknown): unknown {
  if (!isRecord(response)) throw new TypeError('thread response is not an object');
  return response.context;
}
function failure(error: unknown): { code: unknown; error: unknown } {
  return isRecord(error) ? { code: error.code, error: error.message } : { code: undefined, error: undefined };
}
function portOf(address: AddressInfo | string | null): number {
  if (address === null || typeof address === 'string') throw new TypeError('server is not listening on a TCP port');
  return address.port;
}
function messageRow(w: HappyWindow): HappyHTMLElement {
  const row = w.document.querySelector('.message');
  if (!(row instanceof w.HTMLElement)) throw new TypeError('message row missing');
  return row;
}

// `ws` ships no type declarations in this workspace; WebSocketServer is loaded and its constructed
// server is shape-checked (clients are checked one by one where they are terminated).
interface WsServer extends EventEmitter {
  readonly clients: Set<unknown>;
  close(): void;
  address(): AddressInfo | string | null;
}
type WsServerConstructor = new (options: { host: string; port: number }) => unknown;
function isWsServerConstructor(value: unknown): value is WsServerConstructor {
  return typeof value === 'function';
}
function isWsServer(value: unknown): value is WsServer {
  return value instanceof EventEmitter && 'clients' in value && value.clients instanceof Set && 'close' in value && typeof value.close === 'function' && 'address' in value && typeof value.address === 'function';
}
function isTerminable(value: unknown): value is { terminate(): void } {
  return isRecord(value) && typeof value.terminate === 'function';
}
function wsServer(value: unknown): WsServer {
  if (!isWsServer(value)) throw new TypeError('ws constructed an unexpected WebSocketServer');
  return value;
}
function terminable(value: unknown): { terminate(): void } {
  if (!isTerminable(value)) throw new TypeError('ws server client cannot be terminated');
  return value;
}
function loadWebSocketServer(): WsServerConstructor {
  const ws: unknown = createRequire(__filename)('ws');
  if (typeof ws !== 'function') throw new TypeError('ws did not export a WebSocket constructor');
  const server: unknown = Reflect.get(ws, 'WebSocketServer');
  if (!isWsServerConstructor(server)) throw new TypeError('ws did not export WebSocketServer');
  return server;
}

async function page(t: TestContext, send: Send, { thread = false } = {}) {
  const { Window } = await import('happy-dom');
  const w = new Window({ url: 'https://app.slack.com/client/T123456/C123456' });
  t.after(() => w.happyDOM.close());
  Object.defineProperty(w, 'crypto', { value: webcrypto });
  let click: TEventListener | undefined,
    controller: unknown,
    read: unknown,
    clock = Date.now();
  const add = w.Element.prototype.addEventListener;
  w.Element.prototype.addEventListener = function (type, fn, ...rest) {
    if (type === 'click' && this.hasAttribute('data-slack-codex-reply')) click = fn;
    return add.call(this, type, fn, ...rest);
  };
  const timeout = w.setTimeout.bind(w);
  Object.defineProperty(w, 'Date', {
    value: class extends Date {
      static now() {
        return clock;
      }
    },
  });
  // The 500 ms retry delay is advanced on a virtual clock; the fake intentionally returns an Immediate.
  Object.defineProperty(w, 'setTimeout', {
    configurable: true,
    enumerable: true,
    writable: true,
    value: (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
      ms === 500 ? ((clock += 500), setImmediate(fn, ...args)) : timeout(fn, ms, ...args),
  });
  w.document.body.innerHTML = '<div class="message" data-target="initial">hello</div>';
  const row = w.document.querySelector('.message');
  Object.assign(w, {
    slackReplyCapture: {
      rows: '.message',
      anchor: (r: HappyHTMLElement) => r,
      identity: (_r: HappyHTMLElement) => ({ provider: 'slack', workspaceId: context.workspaceId, channelId: context.channelId, threadTs: context.threadTs, messageTs: context.messageTs }),
      read: (r: HappyHTMLElement) => ({ ts: context.messageTs, text: r.textContent.replace('自分のLLMで安全に送信', ''), author: 'a' }),
      selection: (r: HappyHTMLElement) => r.dataset.target,
      capture: async (_row: unknown, _current: unknown, fetch: (request: ThreadRequest) => Promise<unknown>) =>
        thread
          ? threadContext(
              await fetch({
                workspaceId: context.workspaceId,
                channelId: context.channelId,
                threadTs: context.threadTs,
                messageTs: context.messageTs,
              }),
            )
          : context,
    },
  });
  Object.assign(w, {
    chrome: {
      runtime: {
        id: 'owned',
        getURL: (p: string) => 'chrome-extension://owned/' + p,
        onMessage: {
          addListener(fn: unknown) {
            read = fn;
          },
        },
        sendMessage: (raw: unknown) => {
          const m = ContentMessage.parse(raw);
          return m.type === 'setup:reply'
            ? Promise.resolve({ status: 'ready' })
            : m.type === 'inline:list'
              ? Promise.resolve([])
              : m.type === 'inline:open' || m.type === 'inline:restore'
                ? Promise.resolve({ status: 'ready', panelId: m.panelId, token: randomUUID(), key: context.messageTs })
                : m.type.startsWith('inline:')
                  ? Promise.resolve({ status: 'closed' })
                  : send(m, w);
        },
      },
    },
  });
  for (const file of ['reply-preparation.js', 'inline-panels.js'] as const) w.eval(contentScriptSource(file));
  const panels: unknown = Reflect.get(w, 'noscratchInlinePanels');
  if (!isInlinePanels(panels)) throw new TypeError('inline-panels.js did not install noscratchInlinePanels');
  const factory = panels.create;
  panels.create = deps => (controller = factory(deps));
  w.eval(contentScriptSource('content.js'));
  return {
    w,
    row,
    click: (): unknown => {
      const listener = click;
      if (typeof listener !== 'function') throw new TypeError('reply click listener was not installed');
      return Reflect.apply(listener, undefined, [{ isTrusted: true, stopPropagation() {} }]);
    },
    state: (): CaptureState => {
      if (!isCaptureController(controller)) throw new TypeError('inline panel controller was not created');
      return CaptureState.parse(controller.captureState());
    },
  };
}
test('read-only NOT_READY retries retain click identity and create one actual reply session', async t => {
  const base = await upstream();
  let probes = 0;
  const provider = Object.assign(base, {
    start: async () => {},
    stop: () => base.disconnect(),
    registerConnection: async (identity: { connectionId: string; secret: string }) => ({
      ...identity,
      generation: base.status().generation,
      wsUrl: 'ws://127.0.0.1:12345/ws',
    }),
  });
  provider.setHandler(async () => {
    if (++probes === 1) return { isError: true, content: [{ type: 'text', text: 'NOT_READY' }] };
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            provider: 'slack',
            workspaceId: context.workspaceId,
            accountId: 'account',
            conversationId: context.channelId,
            threadId: context.threadTs,
            messageId: context.messageTs,
          }),
        },
      ],
    };
  });
  const rt = await makeRuntime({
    providerFactory: () => provider,
    now: Date.now,
    management: {
      token: 'm'.repeat(64),
      status: (): Descriptor => descriptor,
      stop: async () => {
        throw new TypeError('management stop is not part of this fixture');
      },
    },
  });
  t.after(() => rt.cleanup());
  const descriptor = await rt.start();
  const bootstrap = BridgeBootstrap.parse(
    await bridgeRequest(descriptor, { op: 'extension-bootstrap' }, { managementToken: 'm'.repeat(64) }),
  );
  let sends = 0,
    preparing: CaptureState | undefined;
  const h = await page(t, async message => {
    sends++;
    preparing = h.state();
    try {
      return await bridgeRequest(
        bootstrap,
        { op: 'reply-capture', tabId: 7, context: message.context },
        { connectionId: bootstrap.connectionId, backgroundToken: bootstrap.secret },
      );
    } catch (error) {
      return failure(error);
    }
  });
  await h.click();
  const state = h.state();
  assert.equal(state.status, 'ready');
  assert.equal(sends, 2);
  assert.equal(state.id, preparing?.id);
  assert.equal(state.issuedAt, preparing?.issuedAt);
  const command = {
    op: 'reply-start',
    appId: rt.instanceId,
    requestId: state.id,
    issuedAt: state.issuedAt,
    captureId: state.captureId,
    context: state.context,
  };
  const a = StartedSession.parse(await bridgeRequest(bootstrap, command, { deviceToken: bootstrap.deviceToken }));
  assert.equal(StartedSession.parse(await bridgeRequest(bootstrap, command, { deviceToken: bootstrap.deviceToken })).id, a.id);
  assert.equal(rt.liveOwnedChildren(), 1);
  assert.equal(probes, 3);
});
for (const code of ['STOPPED', 'TARGET_MISMATCH', 'AUTH_FAILED', 'CAPTURE_UNAVAILABLE', 'CAPABILITY_UNAVAILABLE'])
  test(code + ' is never retried', async t => {
    let calls = 0;
    const h = await page(t, async () => {
      calls++;
      return { code, error: code };
    });
    await h.click();
    assert.equal(calls, 1);
    assert.equal(h.state().status, 'error');
  });
for (const change of ['navigation', 'target', 'text'])
  test('pending capture cancels on ' + change, async t => {
    let calls = 0;
    const h = await page(t, async (_m, w) => {
      calls++;
      if (change === 'navigation') w.history.replaceState(null, '', '/client/T123456/C999999');
      else if (change === 'target') messageRow(w).dataset.target = 'replacement';
      else {
        const text = messageRow(w).firstChild;
        if (!text) throw new TypeError('message text missing');
        text.textContent = 'edited';
      }
      return { code: 'NOT_READY', error: 'wait' };
    });
    await h.click();
    assert.equal(calls, 1);
    assert.equal(h.state().status, 'error');
    assert.match(h.state().message ?? '', /切り替|変更/);
  });
test('read-only thread preparation continues beyond 15 seconds and resumes the same click when ready', async t => {
  let calls = 0;
  const h = await page(
    t,
    async m => {
      calls++;
      return m.type === 'thread:read' && calls === 1
        ? { code: 'NOT_READY', error: 'wait' }
        : m.type === 'thread:read'
          ? { context }
          : { captureId: 'capture', expiresAt: Date.now() + 300000 };
    },
    { thread: true },
  );
  await h.click();
  assert.equal(h.state().status, 'ready');
  assert.equal(calls, 3);
  let retries = 0;
  const cold = await page(t, async () => {
    retries++;
    return retries <= 31
      ? { code: 'NOT_READY', error: 'wait' }
      : { captureId: 'after-cold-start', expiresAt: Date.now() + 300000 };
  });
  await cold.click();
  assert.equal(cold.state().status, 'ready');
  assert.equal(cold.state().captureId, 'after-cold-start');
  assert.equal(retries, 32);
});

for (const [name, result] of [
  ['late success', { captureId: 'late-capture', expiresAt: Date.now() + 300000 }],
  ['late terminal error', { code: 'AUTH_FAILED', error: '再認証してください' }],
] as const) test(`one silent preparation request retains its ${name} after 15 seconds`, async t => {
  let calls = 0;
  const h = await page(t, async (_message, w) => {
    calls++;
    const started = w.Date.now();
    return new Promise(resolve => {
      const finish = (): void => {
        if (w.Date.now() - started > 15000) resolve(result);
        else setImmediate(finish);
      };
      finish();
    });
  });
  const clicked = h.click();
  await new Promise(setImmediate);
  const pendingMessage = h.state().message;
  await clicked;
  assert.equal(pendingMessage, 'LLMを起動しています…');
  assert.equal(calls, 1);
  if ('captureId' in result) {
    assert.equal(h.state().status, 'ready');
    assert.equal(h.state().captureId, result.captureId);
  } else {
    assert.equal(h.state().status, 'error');
    assert.match(h.state().message ?? '', /認証/);
  }
});

test('ready capture is withdrawn before panel start after target navigation', async t => {
  const h = await page(t, async () => ({ captureId: 'ready-capture' }));
  await h.click();
  assert.equal(h.state().status, 'ready');
  h.w.history.replaceState(null, '', '/client/T123456/C999999');
  assert.equal(h.state().status, 'error');
  assert.equal(h.state().captureId, undefined);
});

test('native silent bootstrap timeout is nonretryable even for clicks sharing a pending bootstrap', async t => {
  const WebSocketServer = loadWebSocketServer();
  const server = wsServer(new WebSocketServer({ host: '127.0.0.1', port: 0 }));
  await once(server, 'listening');
  t.after(() => {
    for (const client of server.clients) terminable(client).terminate();
    server.close();
  });
  let connections = 0,
    sends = 0,
    pending: Promise<unknown> | null | undefined;
  server.on('connection', () => connections++);
  // The service identity type requires an instance id; this server never answers, so it is inert.
  const descriptor = {
    protocolVersion: 2,
    minProtocolVersion: 2,
    maxProtocolVersion: 2,
    instanceId: 'fixture-instance',
    endpoint: `ws://127.0.0.1:${portOf(server.address())}/terminal`,
    publicKey: b64(nacl.box.keyPair().publicKey),
  };
  const native = createNativeHost({
    ensureService: async () => descriptor,
    request: (d, c) => bridgeRequest(d, c, {}, { timeoutMs: 30 }),
  });
  const h = await page(t, async () => {
    sends++;
    pending ||= native({ type: 'connect', protocolVersion: 2 }).finally(() => {
      pending = null;
    });
    try {
      return await pending;
    } catch (error) {
      return failure(error);
    }
  });
  const first = h.click();
  await new Promise(setImmediate);
  await Promise.all([first, h.click()]);
  assert.equal(h.state().status, 'error');
  assert.equal(sends, 1);
  assert.equal(connections, 1);
  await assert.rejects(native({ type: 'connect', protocolVersion: 2 }), { code: 'CAPTURE_TIMEOUT' });
});

for (const rejection of [401, 403, 'identity'])
  test('native bootstrap ' + rejection + ' is never retried by content', async t => {
    let rejectHealth = false,
      owner: z.infer<typeof BridgeOwnerFile> | undefined,
      healthCalls = 0;
    const health = http.createServer((_req, res) => {
      healthCalls++;
      res.writeHead(rejectHealth && typeof rejection === 'number' ? rejection : 200, {
        'content-type': 'application/json',
      });
      res.end(
        JSON.stringify({
          ...owner,
          productId: 'slack-terminal',
          protocolVersion: 2,
          pid: 789,
          instanceId: rejectHealth && rejection === 'identity' ? 'foreign' : owner?.instanceId,
        }),
      );
    });
    health.listen(0, '127.0.0.1');
    await once(health, 'listening');
    t.after(() => {
      health.closeAllConnections();
      health.close();
    });
    const origin = `http://127.0.0.1:${portOf(health.address())}`;
    const rt = await makeRuntime({
      providerFactory: (): BrowserSupervisor =>
        createBrowserSupervisor({
          profile: rt.profile,
          entrypoint: '/packaged/index.js',
          nodePath: process.execPath,
          spawn(_file: string, _args: string[], { env }: SpawnOptions): ChildProcess {
            const descriptorFile = env?.SLACK_TERMINAL_BRIDGE_DESCRIPTOR;
            if (!descriptorFile) throw new TypeError('bridge descriptor path missing');
            owner = BridgeOwnerFile.parse(JSON.parse(fs.readFileSync(descriptorFile, 'utf8')));
            // An unspawned ChildProcess is the real type the supervisor expects; pid and stdio are faked.
            const child = new ChildProcess();
            const ready = new PassThrough(),
              control = new PassThrough();
            Object.defineProperty(child, 'pid', { value: 789 });
            Object.defineProperty(child, 'stdio', { value: [null, null, null, ready, control] });
            child.kill = () => child.emit('exit', 0);
            control.on('finish', child.kill);
            queueMicrotask(() =>
              ready.write(JSON.stringify({ ...owner, type: 'slack-terminal-ready', pid: 789, origin }) + '\n'),
            );
            return child;
          },
          clientFactory: async () => ({
            close: async () => {},
            callTool: async () => ({ content: [{ type: 'text', text: '{}' }] }),
            listTools: async () => {
              throw new TypeError('listTools is not part of this fixture');
            },
          }),
        }),
      management: {
        token: 'm'.repeat(64),
        status: (): Descriptor => descriptor,
        stop: async () => {
          throw new TypeError('management stop is not part of this fixture');
        },
      },
    });
    t.after(() => rt.cleanup());
    const descriptor = await rt.start();
    rejectHealth = true;
    const before = healthCalls;
    let sends = 0,
      code: unknown;
    const native = createNativeHost({
      ensureService: async () => descriptor,
      request: (d, c) => bridgeRequest(d, c, { managementToken: 'm'.repeat(64) }),
    });
    const h = await page(t, async () => {
      sends++;
      try {
        return await native({ type: 'connect', protocolVersion: 2 });
      } catch (error) {
        const result = failure(error);
        code = result.code;
        return result;
      }
    });
    await h.click();
    assert.equal(code, rejection === 'identity' ? 'TARGET_MISMATCH' : 'AUTH_FAILED');
    assert.equal(sends, 1);
    assert.ok(healthCalls - before >= 1);
    assert.equal(h.state().status, 'error');
    assert.equal(rt.liveOwnedChildren(), 0);
  });

test('explicit read-only NOT_READY is bounded and becomes an actionable launch error', async t => {
  let calls = 0;
  const h = await page(t, async () => {
    calls++;
    return { code: 'NOT_READY', error: 'NOT_READY' };
  });
  await h.click();
  assert.equal(h.state().status, 'error');
  assert.match(h.state().message ?? '', /起動できません|接続を確認/);
  assert.ok(calls <= 122);
});
test('expired Ask is actionable and never treated as reconnect/retry', async t => {
  let calls = 0;
  const p = await page(t, async () => {
    calls++;
    return { error: 'Local connection unavailable', code: 'APPROVAL_EXPIRED' };
  });
  await p.click();
  assert.match(p.state().message ?? '', /確認.*時間切れ/);
  assert.doesNotMatch(p.state().message ?? '', /Local connection unavailable/);
  assert.equal(calls, 1);
});
