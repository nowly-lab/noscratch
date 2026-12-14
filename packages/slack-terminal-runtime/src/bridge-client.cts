import WebSocket from 'ws';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { nacl, b64, bytes, seal, open } from './crypto.cjs';
import { LEGACY_EXTENSION_ID } from './extension-origins.cjs';
type CodedError = Error & { code: string };
const failure = (code: string, message: string): CodedError => Object.assign(Error(message), { code });
export type BridgeDescriptor = { endpoint: string; publicKey: string; instanceId?: string };
export type BridgeIdentity = { appId: unknown; clientId: unknown; cwd: unknown };
// Responses and events are relayed to the caller, which validates their protocol shape.
export type BridgeCommand = { appId?: unknown; [key: string]: unknown };
// A confirmed send with files may take up to the dispatcher's 120 s; wait a little longer.
export const CONFIRM_TIMEOUT_MS = 130000;
export const requestTimeout = (command: BridgeCommand, timeoutMs: number): number =>
  command.op === 'pending-send-confirm' ? Math.max(timeoutMs, CONFIRM_TIMEOUT_MS) : timeoutMs;
export type BridgeConnection = {
  identity: BridgeIdentity;
  request(command: BridgeCommand): Promise<unknown>;
  close(): void;
};
export type BridgeOptions = { timeoutMs?: number; onEvent?: (event: unknown) => void; onClose?: (error: unknown) => void };
const Frame = z.looseObject({
  type: z.unknown().optional(),
  n: z.unknown().optional(),
  challenge: z.unknown().optional(),
  appId: z.unknown().optional(),
  clientId: z.unknown().optional(),
  cwd: z.unknown().optional(),
  event: z.unknown().optional(),
  id: z.unknown().optional(),
  response: z.unknown().optional(),
});
const Response = z.union([
  z.looseObject({ ok: z.literal(true), value: z.unknown().optional() }),
  z.looseObject({ ok: z.literal(false), code: z.unknown().optional(), message: z.unknown().optional() }),
]);
type PendingCall = { resolve(value: unknown): void; reject(error: unknown): void; timer: ReturnType<typeof setTimeout> };
// Shared encrypted transport for private local-process clients. Credentials and
// ready-frame tokens never leave this module's caller in the main process.
export function connectBridge(descriptor: BridgeDescriptor, auth: object, { timeoutMs = 15000, onEvent = () => {}, onClose = () => {} }: BridgeOptions = {}): Promise<BridgeConnection> {
  return new Promise((resolve, reject) => {
    let ws: WebSocket | undefined,
      received = 0,
      sent = 0,
      ready = false,
      closed = false;
    const pending = new Map<string, PendingCall>();
    const done = (error: unknown) => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      ws?.terminate();
      for (const call of pending.values()) {
        clearTimeout(call.timer);
        call.reject(error);
      }
      pending.clear();
      if (!ready) reject(error);
      else onClose(error);
    };
    const timer = setTimeout(() => done(failure('CAPTURE_TIMEOUT', 'Local runtime timed out')), timeoutMs);
    try {
      const url = new URL(descriptor.endpoint);
      if (url.hostname !== '127.0.0.1' || url.protocol !== 'ws:' || url.pathname !== '/terminal')
        throw Error('Invalid local endpoint');
      const keys = nacl.box.keyPair();
      const shared = nacl.box.before(bytes(descriptor.publicKey, 32), keys.secretKey);
      // Encrypted snapshots include the full 2,000-line terminal scrollback.
      // Node client authenticated by the management token; the Origin only has to pass the
      // server's browser-origin gate, and the legacy ID is always allowed.
      const socket = new WebSocket(descriptor.endpoint, { origin: 'chrome-extension://' + LEGACY_EXTENSION_ID, maxPayload: 8 * 1024 * 1024 });
      ws = socket;
      socket.on('error', () => done(failure('CAPTURE_UNAVAILABLE', 'Local runtime unavailable')));
      socket.on('close', code =>
        done(failure(code === 1008 ? 'AUTH_FAILED' : 'CAPTURE_UNAVAILABLE', 'Local runtime disconnected')),
      );
      socket.on('open', () => socket.send(JSON.stringify({ type: 'hello', publicKey: b64(keys.publicKey) })));
      socket.on('message', raw => {
        if (closed) return;
        try {
          const m = Frame.parse(open(raw.toString(), shared));
          if (m.type === 'challenge' && !ready) {
            socket.send(seal({ type: 'auth', challenge: m.challenge, ...auth }, shared));
            return;
          }
          if (m.n !== ++received) throw Error('Sequence');
          if (m.type === 'ready' && !ready) {
            if (descriptor.instanceId && m.appId !== descriptor.instanceId)
              throw failure('TARGET_MISMATCH', 'Stale runtime');
            ready = true;
            clearTimeout(timer);
            resolve({
              identity: { appId: m.appId, clientId: m.clientId, cwd: m.cwd },
              request(command) {
                if (closed) return Promise.reject(failure('CAPTURE_UNAVAILABLE', 'Local runtime disconnected'));
                const id = randomUUID();
                return new Promise((resolveRequest, rejectRequest) => {
                  const timer = setTimeout(() => {
                    pending.delete(id);
                    rejectRequest(failure('CAPTURE_TIMEOUT', 'Local runtime timed out'));
                  }, requestTimeout(command, timeoutMs));
                  pending.set(id, { resolve: resolveRequest, reject: rejectRequest, timer });
                  socket.send(
                    seal(
                      {
                        type: 'request',
                        n: ++sent,
                        id,
                        command: command.appId ? command : { ...command, instanceId: m.appId },
                      },
                      shared,
                    ),
                  );
                });
              },
              close() {
                done(failure('CAPTURE_UNAVAILABLE', 'Local client disconnected'));
              },
            });
            return;
          }
          if (!ready) throw Error('Invalid response');
          if (m.type === 'event') {
            onEvent(m.event);
            return;
          }
          if (m.type !== 'response') throw Error('Invalid response');
          const call = typeof m.id === 'string' ? pending.get(m.id) : undefined;
          // A timed-out request may complete later; never replay it.
          if (!call || typeof m.id !== 'string') return;
          pending.delete(m.id);
          clearTimeout(call.timer);
          call.resolve(m.response);
        } catch (error) {
          done(error);
        }
      });
    } catch (error) {
      done(error);
    }
  });
}
export async function bridgeRequest(descriptor: BridgeDescriptor, command: BridgeCommand, auth: object, options?: BridgeOptions): Promise<unknown> {
  const client = await connectBridge(descriptor, auth, options);
  try {
    const response = Response.parse(await client.request(command));
    if (!response.ok)
      throw Object.assign(Error(typeof response.message === 'string' ? response.message : undefined), { code: response.code });
    return response.value;
  } finally {
    client.close();
  }
}
