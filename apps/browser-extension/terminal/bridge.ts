import nacl from 'tweetnacl';
import { z } from 'zod';
import { nativeMessagingCode } from './connection-errors.js';
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
const Identity = z.strictObject({ connectionId: z.string().uuid(), secret: z.string().regex(/^[a-f0-9]{64}$/) });
const Bootstrap = z.object({
  appVersion: z.string().optional(),
  runtimeVersion: z.string().optional(),
  protocolVersion: z.literal(2),
  minProtocolVersion: z.literal(2),
  maxProtocolVersion: z.literal(2),
  instanceId: z.string(),
  endpoint: z.string().url(),
  publicKey: z.string(),
  deviceToken: z.string().regex(/^[a-f0-9]{64}$/),
  connectionId: Identity.shape.connectionId,
  secret: Identity.shape.secret,
  generation: z.string().min(1),
  wsUrl: z.string().url(),
});
export type BootstrapValue = z.infer<typeof Bootstrap>;
type BrowserIdentity = z.infer<typeof Identity>;
type Sender = { id?: string; url?: string; frameId?: number; tab?: { id?: number } };
type BridgeDependencies = {
  extensionId: string;
  getURL: (path: string) => string;
  readIdentity: () => Promise<object | undefined>;
  saveIdentity: (identity: BrowserIdentity) => Promise<void>;
  native: (request: { [key: string]: Json }) => Promise<Json>;
  rpc: (bootstrap: BootstrapValue, command: Json) => Promise<Json>;
};
const Message = z.object({
  type: z.string(),
  context: z.json().optional(),
  target: z
    .object({ workspaceId: z.string(), channelId: z.string(), threadTs: z.string(), messageTs: z.string() })
    .optional(),
});
const pageProvider = (sender: Sender): string | null => {
  try {
    const url = new URL(sender.url || '');
    if (sender.frameId !== 0 || !sender.tab?.id) return null;
    if (url.origin === 'https://app.slack.com' && url.pathname.startsWith('/client/')) return 'slack';
    if (['https://www.chatwork.com', 'https://chatwork.com'].includes(url.origin)) return 'chatwork';
    if (url.origin === 'https://mail.google.com' && url.pathname.startsWith('/mail/')) return 'gmail';
    if (url.origin === 'https://x.com') return 'x';
    if (url.origin === 'https://teams.live.com') return 'teams';
  } catch {}
  return null;
};
export function createTerminalBridge(deps: BridgeDependencies) {
  // Name Chrome's refusal once here, so every screen shows the same retry instructions.
  const native = (request: { [key: string]: Json }) =>
    deps.native(request).catch((error: unknown) => {
      throw Error(nativeMessagingCode(error instanceof Error ? error.message : String(error)), { cause: error });
    });
  let pending: Promise<BootstrapValue> | null = null;
  const bootstrap = (): Promise<BootstrapValue> => {
    if (pending) return pending;
    pending = (async () => {
      const saved = await deps.readIdentity();
      const identity = saved ? Identity.parse(saved) : undefined;
      const raw = await native({ type: 'connect', protocolVersion: 2, ...(identity ? { identity } : {}) });
      const error = z.object({ error: z.string(), code: z.string().optional() }).safeParse(raw);
      if (error.success) throw Error(error.data.code || error.data.error);
      const result = Bootstrap.safeParse(raw);
      if (!result.success) throw Error('UPGRADE_REQUIRED');
      const b = result.data;
      for (const [endpoint, pathname] of [
        [b.endpoint, '/terminal'],
        [b.wsUrl, '/ws'],
      ]) {
        const url = new URL(endpoint!);
        if (
          url.protocol !== 'ws:' ||
          url.hostname !== '127.0.0.1' ||
          url.pathname !== pathname ||
          !url.port ||
          url.username ||
          url.password ||
          url.search ||
          url.hash
        )
          throw Error('Invalid local bootstrap');
      }
      if (identity && (b.connectionId !== identity.connectionId || b.secret !== identity.secret))
        throw Error('Browser identity changed');
      await deps.saveIdentity({ connectionId: b.connectionId, secret: b.secret });
      return b;
    })().finally(() => {
      pending = null;
    });
    return pending;
  };
  return {
    bootstrap,
    async handle(raw: object, sender: Sender): Promise<Json | undefined> {
      if (sender.id !== deps.extensionId) return;
      const parsed = Message.safeParse(raw);
      if (!parsed.success) return;
      const m = parsed.data;
      if (m.type === 'offscreen:getUrl') {
        if (sender.url !== deps.getURL('offscreen/offscreen.html') || sender.tab) return;
        const b = await bootstrap();
        return { url: b.wsUrl, secret: b.secret, connectionId: b.connectionId, generation: b.generation };
      }
      if (m.type === 'reply:capture' || m.type === 'thread:read') {
        const provider = pageProvider(sender);
        if (!provider) return;
        const b = await bootstrap();
        if (m.type === 'reply:capture') {
          const context = z
            .object({ provider: z.enum(['slack', 'chatwork', 'gmail', 'x', 'teams']).optional() })
            .passthrough()
            .parse(m.context);
          if ((context.provider || 'slack') !== provider) throw Error('TARGET_MISMATCH');
          const result = await deps.rpc(b, { op: 'reply-capture', tabId: sender.tab!.id!, context: m.context! });
          // Explicit allowlist: never forward an arbitrary server object to content.
          return z.object({ captureId: z.string(), expiresAt: z.number() }).parse(result);
        }
        if (provider !== 'slack' || !m.target || new URL(sender.url!).pathname.split('/')[2] !== m.target.workspaceId)
          return;
        const result = await native({
          type: 'read-thread',
          protocolVersion: 2,
          identity: { connectionId: b.connectionId, secret: b.secret },
          tabId: sender.tab!.id!,
          target: m.target,
        });
        return z
          .union([z.object({ context: z.json() }), z.object({ error: z.string(), code: z.string().optional() })])
          .parse(result) as Json;
      }
      return;
    },
  };
}
const b64 = (v: Uint8Array) => btoa(Array.from(v, b => String.fromCharCode(b)).join(''));
const bytes = (v: string) => Uint8Array.from(atob(v), c => c.charCodeAt(0));
export function requestCapture(b: BootstrapValue, command: Json): Promise<Json> {
  return new Promise((resolve, reject) => {
    const keys = nacl.box.keyPair(),
      key = nacl.box.before(bytes(b.publicKey), keys.secretKey),
      id = crypto.randomUUID();
    const ws = new WebSocket(b.endpoint);
    let received = 0,
      ready = false,
      settled = false;
    const finish = (error: Error | null, value: Json = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.close();
      error ? reject(error) : resolve(value);
    };
    // One provider call can wait up to20s for Ask and30s overall; leave transport overhead.
    const timer = setTimeout(() => finish(Error('CAPTURE_TIMEOUT')), 45000);
    const send = (value: object) => {
      const nonce = nacl.randomBytes(24),
        body = nacl.box.after(new TextEncoder().encode(JSON.stringify(value)), nonce, key),
        bundle = new Uint8Array(24 + body.length);
      bundle.set(nonce);
      bundle.set(body, 24);
      ws.send(b64(bundle));
    };
    ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', publicKey: b64(keys.publicKey) }));
    ws.onerror = () => finish(Error('CAPTURE_UNAVAILABLE'));
    ws.onclose = event => finish(Error(event.code === 1008 ? 'AUTH_FAILED' : 'CAPTURE_UNAVAILABLE'));
    ws.onmessage = event => {
      try {
        if (typeof event.data !== 'string') throw Error('Invalid frame');
        const bundle = bytes(event.data),
          plain = nacl.box.open.after(bundle.slice(24), bundle.slice(0, 24), key);
        if (!plain) throw Error('Invalid frame');
        const m = z
          .object({
            type: z.string(),
            challenge: z.string().optional(),
            n: z.number().optional(),
            appId: z.string().optional(),
            id: z.string().optional(),
            response: z.object({ ok: z.boolean(), value: z.json().optional(), code: z.string().optional() }).optional(),
          })
          .parse(JSON.parse(new TextDecoder().decode(plain)));
        if (m.type === 'challenge' && !ready) {
          send({ type: 'auth', challenge: m.challenge, connectionId: b.connectionId, backgroundToken: b.secret });
          return;
        }
        if (m.n !== ++received) throw Error('Sequence');
        if (m.type === 'ready' && !ready) {
          if (m.appId !== b.instanceId) throw Error('Stale runtime');
          ready = true;
          send({
            type: 'request',
            n: 1,
            id,
            command: { ...z.record(z.string(), z.json()).parse(command), instanceId: b.instanceId },
          });
          return;
        }
        if (m.type === 'event') return;
        if (m.type !== 'response' || m.id !== id || !m.response?.ok)
          throw Error(m.response?.code || 'CAPTURE_UNAVAILABLE');
        finish(null, m.response.value ?? null);
      } catch (error) {
        finish(error instanceof Error ? error : Error('CAPTURE_UNAVAILABLE'));
      }
    };
  });
}
let bridge: ReturnType<typeof createTerminalBridge> | undefined;
export const productBridge = () =>
  (bridge ??= createTerminalBridge({
    extensionId: chrome.runtime.id,
    getURL: path => chrome.runtime.getURL(path),
    readIdentity: async () => {
      await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
      const value = await chrome.storage.local.get('slackTerminalIdentity');
      return value.slackTerminalIdentity as BrowserIdentity | undefined;
    },
    saveIdentity: async identity => {
      await chrome.storage.local.set({ slackTerminalIdentity: identity });
    },
    native: request => chrome.runtime.sendNativeMessage('com.nowly.slack_terminal', request),
    rpc: requestCapture,
  }));
export const TERMINAL_MESSAGE_TYPES = new Set([
  'reply:capture',
  'thread:read',
  'offscreen:getUrl',
]);
