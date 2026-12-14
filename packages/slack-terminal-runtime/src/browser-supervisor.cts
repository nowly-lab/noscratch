import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID, randomBytes } from 'node:crypto';
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { Readable } from 'node:stream';
import { z } from 'zod';
import { allowedExtensionIds } from './extension-origins.cjs';
import { ToolList, ToolResult, type ConnectionRegistration, type ProviderStatus, type ToolCall, type ToolCallOptions, type ToolClient } from './provider-client.cjs';
type CodedError = Error & { code: string };
const fail = (code: string): CodedError => Object.assign(new Error(code), { code });
export type BridgeClient = ToolClient & { close(): Promise<void> };
type Timer = ReturnType<typeof setTimeout>;
export type Clock = { setTimeout(callback: () => void, ms: number): Timer; clearTimeout(timer: Timer | undefined): void };
export type FetchLike = (
  input: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
export type SpawnBridge = (command: string, args: string[], options: SpawnOptions) => ChildProcess;
type Owner = {
  child: ChildProcess;
  generation: string;
  secret: string;
  configDir: string;
  exited: boolean;
  ready: boolean;
  origin?: string;
  cancel?: ((error?: Error) => void) | null;
  client?: BridgeClient;
};
export type BridgeOwner = { origin: string; secret: string };
type SupervisorState = { state: string; generation: string | null; extensionConnected: boolean };
const HealthIdentity = z.looseObject({
  productId: z.unknown().optional(),
  protocolVersion: z.unknown().optional(),
  instanceId: z.unknown().optional(),
  generation: z.unknown().optional(),
  pid: z.unknown().optional(),
  extensionConnected: z.unknown().optional(),
});
const ReadyLine = z.looseObject({
  type: z.unknown().optional(),
  productId: z.unknown().optional(),
  protocolVersion: z.unknown().optional(),
  instanceId: z.unknown().optional(),
  generation: z.unknown().optional(),
  pid: z.unknown().optional(),
  origin: z.string(),
});
async function bridgeClient({ origin, secret }: BridgeOwner): Promise<BridgeClient> {
  const controllers = new Set<AbortController>();
  let closed = false;
  async function request(pathname: string, body?: ToolCall, options: ToolCallOptions = {}): Promise<unknown> {
    if (closed) throw fail('NOT_READY');
    const controller = new AbortController();
    controllers.add(controller);
    const abort = () => controller.abort();
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) controller.abort();
    const timer = setTimeout(abort, options.timeout || 30000);
    try {
      const response = await fetch(origin + pathname, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + secret, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}), signal: controller.signal,
      });
      if (!response.ok) throw fail(response.status === 401 ? 'AUTH_FAILED' : 'CAPTURE_UNAVAILABLE');
      const value: unknown = await response.json();
      return value;
    } finally { clearTimeout(timer); controllers.delete(controller); options.signal?.removeEventListener('abort',abort); }
  }
  return {
    listTools: async () => ToolList.parse(await request('/tools')),
    callTool: async (body, _schema, options) => ToolResult.parse(await request('/tools/call', body, options)),
    async close() { closed = true; for (const controller of controllers) controller.abort(); },
  };
}
export type BrowserSupervisorOptions = {
  entrypoint: string;
  nodePath: string;
  profile: string;
  spawn?: SpawnBridge;
  clock?: Clock;
  fetch?: FetchLike;
  clientFactory?: (owner: BridgeOwner) => Promise<BridgeClient>;
  readyTimeoutMs?: number;
  stopTimeoutMs?: number;
};
export type BrowserSupervisor = {
  start(): Promise<SupervisorState>;
  stop(): Promise<void>;
  connect(): Promise<{ generation: string; client: BridgeClient }>;
  registerConnection(input: { connectionId: string; secret: string }): Promise<ConnectionRegistration>;
  status(): SupervisorState;
  subscribeStatus(listener: (status: ProviderStatus) => void): () => void;
  /** Rewrites the allowed extension IDs in the running bridge's private descriptor. */
  refreshExtensionIds(ids: readonly string[]): void;
};
export function createBrowserSupervisor({
  entrypoint,
  nodePath,
  profile,
  spawn = nodeSpawn,
  clock = { setTimeout, clearTimeout },
  fetch: fetchRequest = globalThis.fetch,
  clientFactory = bridgeClient,
  readyTimeoutMs = 10000,
  stopTimeoutMs = 2000,
}: BrowserSupervisorOptions): BrowserSupervisor {
  for (const value of [entrypoint, nodePath, profile])
    if (!path.isAbsolute(value)) throw fail('PACKAGED_PATH_REQUIRED');
  const listeners = new Set<(status: ProviderStatus) => void>(),
    instanceId = randomUUID();
  let state: SupervisorState = { state: 'stopped', generation: null, extensionConnected: false },
    current: Owner | undefined,
    startPromise: Promise<SupervisorState> | null | undefined,
    stopPromise: Promise<void> | null | undefined,
    retryTimer: Timer | undefined,
    retries = 0,
    stopping = false;
  const publish = (values: Partial<SupervisorState>) => {
    if (Object.entries(values).every(([key, value]) => Reflect.get(state, key) === value)) return;
    state = { ...state, ...values };
    for (const listener of listeners) {
      try {
        listener({ ...state });
      } catch {
        /* observers cannot break ownership */
      }
    }
  };
  async function health(owner: Owner) {
    let response;
    try {
      response = await fetchRequest(`${owner.origin}/health`, {
        headers: { Authorization: `Bearer ${owner.secret}` },
        signal: AbortSignal.timeout(3000),
      });
    } catch (error) {
      throw fail(error instanceof Error && error.name === 'TimeoutError' ? 'CAPTURE_TIMEOUT' : 'CAPTURE_UNAVAILABLE');
    }
    if (!response.ok) throw fail([401, 403].includes(response.status) ? 'AUTH_FAILED' : 'CAPTURE_UNAVAILABLE');
    let raw: unknown;
    try { raw = await response.json(); }
    catch { throw fail('TARGET_MISMATCH'); }
    const parsed = HealthIdentity.safeParse(raw);
    const identity = parsed.success ? parsed.data : null;
    if (
      !identity ||
      typeof identity.productId !== 'string' ||
      !['noscratch','slack-terminal'].includes(identity.productId) ||
      identity.protocolVersion !== 2 ||
      identity.instanceId !== instanceId ||
      identity.generation !== owner.generation ||
      identity.pid !== owner.child.pid ||
      owner !== current ||
      owner.exited
    )
      throw fail('TARGET_MISMATCH');
    publish({ extensionConnected: identity.extensionConnected === true });
    return identity;
  }
  async function retire(owner: Owner | undefined) {
    if (!owner) return;
    owner.cancel?.(fail('STOPPED'));
    await owner.client?.close().catch(() => {});
    if (owner.exited) return;
    await new Promise<void>((resolve) => {
      const timer = clock.setTimeout(() => {
        owner.child.kill('SIGKILL');
        resolve();
      }, stopTimeoutMs);
      owner.child.once('exit', () => {
        clock.clearTimeout(timer);
        resolve();
      });
      const control = owner.child.stdio[4];
      if (control && 'end' in control) control.end();
    });
  }
  function schedule() {
    if (stopping) return;
    if (retries === 3) {
      publish({ state: 'failed', extensionConnected: false });
      return;
    }
    const delay = [1000, 2000, 4000][retries++] ?? 4000;
    publish({ state: 'backoff', extensionConnected: false });
    retryTimer = clock.setTimeout(() => {
      retryTimer = undefined;
      void begin().catch(() => schedule());
    }, delay);
    retryTimer.unref?.();
  }
  async function launch(): Promise<SupervisorState> {
    const generation = randomUUID(),
      secret = randomBytes(32).toString('hex');
    const configDir = path.join(profile, 'browser-bridge', generation);
    fs.mkdirSync(path.join(configDir, 'extension'), { recursive: true, mode: 0o700 });
    const descriptorPath = path.join(configDir, 'owner.json');
    fs.writeFileSync(
      descriptorPath,
      JSON.stringify({
        productId: 'noscratch',
        protocolVersion: 2,
        instanceId,
        generation,
        secret,
        configDir,
        extensionIds: allowedExtensionIds(),
            }),
      { mode: 0o600 },
    );
    publish({ state: 'starting', generation, extensionConnected: false });
    // Only explicit product environment reaches the owned subprocess.
    const env = {
      PATH: path.dirname(nodePath),
      HOME: configDir,
      TMPDIR: process.env.TMPDIR || '/tmp',
      HOST: '127.0.0.1',
      PORT: '0',
      DO_NOT_TRACK: '1',
      SLACK_TERMINAL_BRIDGE_DESCRIPTOR: descriptorPath,
      SLACK_TERMINAL_READY_FD: '3',
      SLACK_TERMINAL_CONTROL_FD: '4',
    };
    const child = spawn(nodePath, [entrypoint], { env, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    const owner: Owner = { child, generation, secret, configDir, exited: false, ready: false };
    current = owner;
    child.once('exit', () => {
      owner.exited = true;
      owner.cancel?.(fail('NOT_READY'));
      void owner.client?.close().catch(() => {});
      if (current === owner && owner.ready && !stopping) schedule();
    });
    try {
      await new Promise<void>((resolve, reject) => {
        let text = '';
        const timer = clock.setTimeout(() => reject(fail('READY_TIMEOUT')), readyTimeoutMs);
        const settle = (error?: Error) => {
          clock.clearTimeout(timer);
          owner.cancel = null;
          if (error) reject(error);
          else resolve();
        };
        owner.cancel = settle;
        child.once('error', () => settle(fail('SPAWN_FAILED')));
        const readyPipe = child.stdio[3];
        if (!(readyPipe instanceof Readable)) throw fail('SPAWN_FAILED');
        readyPipe.on('data', (chunk: Buffer | string) => {
          text += chunk.toString();
          if (text.length > 8192) return settle(fail('INVALID_READY'));
          if (!text.includes('\n')) return;
          try {
            const value = ReadyLine.parse(JSON.parse(text.split('\n')[0] ?? ''));
            const url = new URL(value.origin);
            if (
              typeof value.type !== 'string' ||
              !['noscratch-ready','slack-terminal-ready'].includes(value.type) ||
              typeof value.productId !== 'string' ||
              !['noscratch','slack-terminal'].includes(value.productId) ||
              value.protocolVersion !== 2 ||
              value.instanceId !== instanceId ||
              value.generation !== generation ||
              value.pid !== child.pid ||
              url.protocol !== 'http:' ||
              url.hostname !== '127.0.0.1' ||
              !url.port ||
              url.pathname !== '/' ||
              url.search ||
              url.hash
            )
              throw fail('INVALID_READY');
            owner.origin = url.origin;
            settle();
          } catch {
            settle(fail('INVALID_READY'));
          }
        });
      });
      await health(owner);
      owner.client = await clientFactory({ origin: owner.origin ?? '', secret: owner.secret });
      if (stopping || owner.exited || owner !== current) throw fail('STOPPED');
      owner.ready = true;
      publish({ state: 'ready' });
      return { ...state };
    } catch (error) {
      await retire(owner);
      if (!stopping) publish({ state: 'failed', extensionConnected: false });
      throw error;
    }
  }
  function begin(): Promise<SupervisorState> {
    const started = launch().finally(() => {
      startPromise = null;
    });
    startPromise = started;
    return started;
  }
  return {
    start() {
      if (startPromise) return startPromise;
      if (current?.ready && !current.exited) return Promise.resolve({ ...state });
      if (retryTimer) return Promise.reject(fail('NOT_READY'));
      stopping = false;
      stopPromise = null;
      retries = 0;
      return begin();
    },
    stop() {
      if (stopPromise) return stopPromise;
      stopping = true;
      clock.clearTimeout(retryTimer);
      retryTimer = undefined;
      const stopped = retire(current).then(() => {
        publish({ state: 'stopped', extensionConnected: false });
      });
      stopPromise = stopped;
      return stopped;
    },
    async connect() {
      const owner = current;
      if (!owner?.ready || owner.exited || stopping || !owner.client) throw fail('NOT_READY');
      await health(owner);
      return { generation: owner.generation, client: owner.client };
    },
    async registerConnection({ connectionId, secret }) {
      const { client, generation } = await this.connect();
      const result = await client.callTool({
        name: 'product_register_connection',
        arguments: { connectionId, secret, generation },
      });
      if (result.isError) throw fail('REGISTRATION_REFUSED');
      if (current?.generation !== generation || current.exited || stopping) throw fail('NOT_READY');
      return { connectionId, generation, wsUrl: (current.origin ?? '').replace('http:', 'ws:') + '/ws' };
    },
    status: () => ({ ...state }),
    refreshExtensionIds(ids) {
      const owner = current;
      if (!owner || owner.exited || stopping) return;
      const file = path.join(owner.configDir, 'owner.json');
      const descriptor: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (typeof descriptor !== 'object' || descriptor === null || Array.isArray(descriptor)) return;
      // A fresh, exclusive temp file so its 0600 mode always applies.
      const temp = `${file}.${randomUUID()}.tmp`;
      fs.writeFileSync(temp, JSON.stringify({ ...descriptor, extensionIds: [...ids] }), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, file);
    },
    subscribeStatus(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
