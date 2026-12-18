import { createHash } from 'node:crypto';
import { errorMessage } from './errors.cjs';
import type { Command, Failure, Response } from './types.cjs';
export const RECEIPT_MS = 86_400_000;
const fail = (code: string, message: string): Failure => ({ ok: false, code, message });
// Receipts cover only the request-bearing reply lifecycle commands.
export type ReceiptCommand = Extract<Command, { requestId: string }>;
// Key-sorted structural copy so equivalent commands hash identically.
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(Reflect.get(value, key))]));
  return value;
}
type Entry = { hash: string; expiresAt: number; pending: boolean; promise: Promise<Response> };
export type ReplyReceipts = {
  has(principal: string, requestId: string): boolean;
  run(principal: string, command: ReceiptCommand, perform: () => Response | Promise<Response>, sessionExists: (sessionId: string | undefined) => boolean): Promise<Response>;
};
export function createReplyReceipts({ now = Date.now, limit = 4096 }: { now?: () => number; limit?: number } = {}): ReplyReceipts {
  const entries = new Map<string, Entry>();
  return {
    has(principal, requestId) { return entries.has(JSON.stringify([principal, requestId])); },
    run(principal, command, perform, sessionExists) {
      const at = now();
      if (command.op === 'reply-start' || command.op === 'knowledge-start') {
        if (at - command.issuedAt > RECEIPT_MS) return Promise.resolve(fail('REQUEST_EXPIRED', '返信操作の有効期限が切れました。メッセージから再度開始してください。'));
        if (command.issuedAt - at > 300_000) return Promise.resolve(fail('INVALID_REQUEST', '返信操作の時刻が未来になっています。'));
      }
      for (const [key, entry] of entries) if (at > entry.expiresAt && !entry.pending) entries.delete(key);
      const key = JSON.stringify([principal, command.requestId]);
      const hash = createHash('sha256').update(JSON.stringify(canonical(command))).digest('hex');
      const existing = entries.get(key);
      if (existing) {
        if (existing.hash !== hash) return Promise.resolve(fail('REQUEST_CONFLICT', 'Request ID has different content'));
        return existing.promise.then(result => (command.op === 'reply-start' || command.op === 'knowledge-start') && result.ok && !sessionExists(sessionIdOf(result.value))
          ? fail('SESSION_EXPIRED', '返信セッションは終了しました。メッセージから再度開始してください。') : result);
      }
      if (entries.size >= limit) return Promise.resolve(fail('LIMIT', '返信操作の保存上限です。有効期限が切れるまでお待ちください。'));
      const issuedAt = command.op === 'reply-start' || command.op === 'knowledge-start' ? command.issuedAt : 0;
      const pendingEntry = { hash, expiresAt: Math.max(at, issuedAt || at) + RECEIPT_MS, pending: true };
      const promise = Promise.resolve().then(perform).then(result => { entry.pending = false; return result; }, (error: unknown) => {
        entry.pending = false;
        return fail('REPLY_FAILED', errorMessage(error) || 'Codexを起動できません。');
      });
      const entry: Entry = { ...pendingEntry, promise };
      entries.set(key, entry);
      return entry.promise;
    },
  };
}
const sessionIdOf = (value: unknown): string | undefined =>
  typeof value === 'object' && value !== null && 'id' in value && typeof value.id === 'string' ? value.id : undefined;
