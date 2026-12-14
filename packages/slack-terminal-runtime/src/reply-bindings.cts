import { randomBytes, randomUUID } from 'node:crypto';
import { BoundTarget } from './reply-contracts.cjs';
import type { BoundTarget as BoundTargetValue, ReplyBinding } from './types.cjs';
const targetKeys = Object.keys(BoundTarget.shape);
const field = (value: object | null | undefined, key: string): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
export const equalTarget = (a: object | null | undefined, b: object | null | undefined): boolean =>
  targetKeys.every(key => field(a, key) === field(b, key));
const fail = (code: string): never => {
  throw Object.assign(Error(code), { code });
};
export type CaptureRegistration = { target: BoundTargetValue; tabId: number; principal: string; expiresAt: number };
export type ResolvedBinding = Readonly<ReplyBinding & { tabId: number; principal: string }>;
export type ReplyBindings = {
  registerCapture(input: CaptureRegistration): string;
  claim(input: ReplyBinding & { principal: string }): { token: string; dispose(): void };
  resolve(token: string): ResolvedBinding | null;
  subscribeRevocation(fn: (token: string) => void): () => void;
  close(): void;
};
type Capture = { target: Readonly<BoundTargetValue>; tabId: number; principal: string; expiresAt: number; used: boolean };
export function createReplyBindings({ lookup, now = Date.now }: { lookup: (sessionId: string) => Readonly<ReplyBinding> | null | undefined; now?: () => number }): ReplyBindings {
  const captures = new Map<string, Capture>(),
    tokens = new Map<string, ResolvedBinding>(),
    listeners = new Set<(token: string) => void>();
  return {
    registerCapture({ target, tabId, principal, expiresAt }) {
      const fixed = Object.freeze(BoundTarget.parse(target));
      if (
        !Number.isSafeInteger(tabId) ||
        tabId <= 0 ||
        typeof principal !== 'string' ||
        !principal ||
        !Number.isFinite(expiresAt) ||
        expiresAt <= now() ||
        expiresAt > now() + 300000
      )
        fail('CAPTURE_UNAVAILABLE');
      for (const [ref, capture] of captures) if (capture.expiresAt <= now()) captures.delete(ref);
      if (captures.size >= 256) fail('NOT_READY');
      const ref = randomUUID();
      captures.set(ref, { target: fixed, tabId, principal, expiresAt, used: false });
      return ref;
    },
    claim({ sessionId, target, credentialRef, principal }) {
      const capture = captures.get(credentialRef);
      if (!capture || capture.expiresAt <= now()) return fail('CAPTURE_EXPIRED');
      if (capture.principal !== principal || !equalTarget(capture.target, target)) fail('TARGET_MISMATCH');
      if (capture.used) fail('CAPTURE_USED');
      capture.used = true;
      const token = randomBytes(32).toString('hex');
      const binding = Object.freeze({
        sessionId,
        credentialRef,
        target: capture.target,
        tabId: capture.tabId,
        principal,
      });
      tokens.set(token, binding);
      return {
        token,
        dispose() {
          if (tokens.delete(token)) for (const fn of listeners) fn(token);
        },
      };
    },
    resolve(token) {
      const record = tokens.get(token);
      if (!record) return null;
      const live = lookup(record.sessionId);
      if (!live || live.credentialRef !== record.credentialRef || !equalTarget(live.target, record.target)) return null;
      // The session binding owns the tab route; a verified reply-rebind moves it to a reopened tab.
      const tabId = field(live, 'tabId');
      return typeof tabId === 'number' && tabId !== record.tabId ? Object.freeze({ ...record, tabId }) : record;
    },
    subscribeRevocation(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    close() {
      for (const token of tokens.keys()) {
        tokens.delete(token);
        for (const fn of listeners) fn(token);
      }
      captures.clear();
    },
  };
}
