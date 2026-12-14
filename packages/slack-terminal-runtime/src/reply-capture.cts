import { randomUUID } from 'node:crypto';
import { ReplyContext, BoundTarget } from './reply-contracts.cjs';
import { failure } from './descriptor.cjs';
import type { ProbeRequest } from './bound-provider.cjs';
import type { CaptureRegistration } from './reply-bindings.cjs';
import type { BoundTarget as BoundTargetValue, ReplyContext as ReplyContextValue } from './types.cjs';
const TTL = 300000;
const selected = (context: ReplyContextValue): { provider: BoundTargetValue['provider']; conversationId: string | null; threadId: string; messageId: string } => ({
  provider: context.provider || 'slack',
  conversationId: context.channelId,
  threadId: context.threadTs,
  messageId: context.messageTs,
});
const matches = (target: BoundTargetValue, context: ReplyContextValue) =>
  target.provider === (context.provider || 'slack') &&
  target.workspaceId === context.workspaceId &&
  target.conversationId === context.channelId &&
  target.threadId === context.threadTs &&
  target.messageId === context.messageTs &&
  (context.provider !== 'gmail' || target.accountId === context.accountEmail) &&
  (context.provider !== 'x' || target.accountId === context.accountHandle.toLowerCase()) &&
  (context.provider !== 'teams' || target.accountId === context.accountId);
export type CaptureProbe = (input: ProbeRequest) => Promise<{ target: unknown }>;
type Capture = { target: BoundTargetValue; tabId: number; principal: string; credentialRef: string; expiresAt: number; used: boolean };
export type ReplyCapture = {
  capture(input: { principal: string; connectionId: string; tabId: number; context: unknown }): Promise<{ captureId: string; expiresAt: number }>;
  resolve(input: { captureId: string; principal: string; context: unknown }): Promise<{ target: BoundTargetValue; credentialRef: string; tabId: number }>;
};
export function createReplyCapture({ probe, bindings, now = Date.now }: {
  probe: CaptureProbe;
  bindings: { registerCapture(input: CaptureRegistration): string };
  now?: () => number;
}): ReplyCapture {
  const captures = new Map<string, Capture>();
  return {
    async capture({ principal, connectionId, tabId, context: raw }) {
      const context = ReplyContext.parse(raw);
      if (!principal || !connectionId || !Number.isSafeInteger(tabId) || tabId < 1)
        throw failure('TARGET_MISMATCH', 'Invalid authenticated sender');
      const { target: rawTarget } = await probe({ ...selected(context), connectionId, tabId });
      const target = BoundTarget.parse(rawTarget);
      if (target.connectionId !== connectionId || !matches(target, context))
        throw failure('TARGET_MISMATCH', 'Selected account or target changed');
      for (const [id, capture] of captures) if (capture.expiresAt <= now()) captures.delete(id);
      if (captures.size >= 256) throw failure('CAPTURE_UNAVAILABLE', 'Too many pending captures');
      const expiresAt = now() + TTL,
        captureId = randomUUID();
      const credentialRef = bindings.registerCapture({ target, tabId, principal, expiresAt });
      captures.set(captureId, { target, tabId, principal, credentialRef, expiresAt, used: false });
      return { captureId, expiresAt };
    },
    async resolve({ captureId, principal, context: raw }) {
      const c = captures.get(captureId);
      if (!c || c.expiresAt <= now()) throw failure('CAPTURE_EXPIRED', '返信キャプチャの有効期限が切れました。');
      if (c.principal !== principal) throw failure('TARGET_MISMATCH', 'Capture belongs to another browser profile');
      if (c.used) throw failure('CAPTURE_USED', 'Capture already consumed');
      const context = ReplyContext.parse(raw);
      if (!matches(c.target, context)) throw failure('TARGET_MISMATCH', 'Selected target changed');
      // Reserve before the async probe so concurrent starts cannot both consume.
      c.used = true;
      const { target } = await probe({ ...selected(context), connectionId: c.target.connectionId, tabId: c.tabId });
      if (JSON.stringify(BoundTarget.parse(target)) !== JSON.stringify(c.target))
        throw failure('TARGET_MISMATCH', 'Selected account or target changed');
      if (c.expiresAt <= now()) throw failure('CAPTURE_EXPIRED', '返信キャプチャの有効期限が切れました。');
      return { target: c.target, credentialRef: c.credentialRef, tabId: c.tabId };
    },
  };
}
