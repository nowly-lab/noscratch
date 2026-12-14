import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { z } from 'zod';
import type { BoundTarget } from './types.cjs';
export type LedgerFailure = { ok: false; code: string };
export type LedgerResult = { ok: boolean; [key: string]: unknown };
export type LedgerCall = {
  operationId?: unknown;
  toolName: string;
  binding: { sessionId: string; target: Readonly<BoundTarget> };
  arguments: Record<string, unknown>;
};
const failure = (code: string): LedgerFailure => ({ ok: false, code });
// Store only the intent digest and outcome, never bearer/capture credentials.
const intent = (call: LedgerCall): string =>
  createHash('sha256')
    .update(
      JSON.stringify([
        call.binding.sessionId,
        Object.entries(call.binding.target).sort(),
        call.toolName,
        Object.entries(call.arguments).sort(),
      ]),
    )
    .digest('hex');
const Entry = z.strictObject({
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  state: z.enum(['inflight', 'finished']),
  result: z.object({ ok: z.boolean() }).passthrough().nullable(),
});
type Records = Record<string, z.infer<typeof Entry>>;
export type OperationLedger = {
  lookup(call: LedgerCall): LedgerResult | null;
  begin(call: LedgerCall): { fresh: true } | { fresh: false; result: LedgerResult };
  finish<T extends LedgerResult>(call: LedgerCall, result: T): T;
};
export function createOperationLedger({ profile }: { profile: string }): OperationLedger {
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  const file = path.join(profile, 'operations.json');
  if (fs.existsSync(file) && (fs.lstatSync(file).isSymbolicLink() || fs.statSync(file).size > 16 * 1024 * 1024))
    throw Error('Unsafe operation ledger');
  let records: Records = fs.existsSync(file) ? z.record(z.string(), Entry).parse(JSON.parse(fs.readFileSync(file, 'utf8'))) : {};
  const save = (next: Records) => {
    const temp = file + '.' + randomUUID();
    let fd: number | undefined;
    try {
      fd = fs.openSync(temp, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify(next));
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(temp, file);
      const dir = fs.openSync(profile, 'r');
      try {
        fs.fsyncSync(dir);
      } finally {
        fs.closeSync(dir);
      }
      records = next;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
    }
  };
  const recovered: Records = Object.fromEntries(
    Object.entries(records).map(([key, entry]) => [
      key,
      entry.state === 'inflight' ? { ...entry, state: 'finished' as const, result: failure('OUTCOME_UNKNOWN') } : entry,
    ]),
  );
  save(recovered);
  const lookup = (call: LedgerCall): LedgerResult | null => {
    if (typeof call.operationId !== 'string') return null;
    const entry = records[call.operationId];
    if (!entry || !Object.hasOwn(records, call.operationId)) return null;
    return entry.digest !== intent(call) ? failure('TARGET_MISMATCH') : entry.result || failure('OUTCOME_UNKNOWN');
  };
  return {
    lookup,
    begin(call) {
      if (typeof call.operationId !== 'string' || !/^[A-Za-z0-9-]{1,128}$/.test(call.operationId))
        throw Error('Invalid operationId');
      const result = lookup(call);
      if (result) return { fresh: false, result };
      if (Object.keys(records).length >= 10000) throw Error('Operation ledger full');
      save({ ...records, [call.operationId]: { digest: intent(call), state: 'inflight', result: null } });
      return { fresh: true };
    },
    finish(call, result) {
      const entry = typeof call.operationId === 'string' ? records[call.operationId] : undefined;
      if (typeof call.operationId !== 'string') throw Error('Ledger intent mismatch');
      if (!entry || entry.digest !== intent(call)) throw Error('Ledger intent mismatch');
      save({ ...records, [call.operationId]: { ...entry, state: 'finished', result } });
      return result;
    },
  };
}
