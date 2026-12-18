// What the reply or knowledge LLM hands to the Mac app: a send for 「送信」, or a knowledge draft for
// 「保存」. The MCP tools (mcp-gateway.mts) and the outbox files of no-MCP mode (outbox.cts) both come
// here, so both are checked the same way. Nothing is sent or saved here: it only waits in the panel.
import { z } from 'zod';
import { sendLimit, type DispatchBinding } from './provider-dispatch.cjs';
import type { PendingSends } from './pending-sends.cjs';
import { attachmentsSupported, type Attachments, type PendingAttachment } from './attachments.cjs';
import { KNOWLEDGE_SAVE_TOOL, KNOWLEDGE_TEXT_LIMIT } from './knowledge-contracts.cjs';

export type LlmOfferInput = {
  binding: DispatchBinding;
  operationId: unknown;
  toolName: string;
  args: Record<string, unknown>;
  // True for an LLM started from a bookmark: it may save knowledge and never send.
  writing: boolean;
  // How the provider classifies toolName (null: not one of its tools).
  kind: 'read' | 'mutation' | null;
  pending: Pick<PendingSends, 'offer'>;
  attachments?: Pick<Attachments, 'inspect' | 'checkLimits'> | undefined;
  replyFolder: string | null;
};
export type LlmOfferResult =
  | { ok: true; status: 'AWAITING_USER_CONFIRMATION' | 'AWAITING_KNOWLEDGE_SAVE' }
  | { ok: false; code: string; file?: string };

const KnowledgeSaveArgs = z.strictObject({ text: z.string().max(KNOWLEDGE_TEXT_LIMIT).refine(value => value.trim().length > 0) });
const SendText = z.looseObject({ text: z.string().min(1).max(sendLimit('slack')), attachments: z.array(z.string().min(1).max(4096)).max(10).optional() });

// The one tool that sends (or, for X, opens the composer) for each service.
export function sendToolFor(provider: DispatchBinding['target']['provider']): string {
  return provider === 'x' ? 'x__open_composer' : `${provider}__send_message`;
}

export async function offerLlmCall({ binding, operationId, toolName, args, writing, kind, pending, attachments, replyFolder }: LlmOfferInput): Promise<LlmOfferResult> {
  if (toolName === KNOWLEDGE_SAVE_TOOL) {
    if (!writing) return { ok: false, code: 'CAPABILITY_UNAVAILABLE' };
    const parsed = KnowledgeSaveArgs.safeParse(args);
    if (!parsed.success) return { ok: false, code: 'INVALID_REQUEST' };
    const offered = pending.offer({ binding, operationId, toolName: KNOWLEDGE_SAVE_TOOL, arguments: { text: parsed.data.text } }, binding.target.provider, []);
    return offered ? { ok: true, status: 'AWAITING_KNOWLEDGE_SAVE' } : { ok: false, code: 'ALREADY_SENDING' };
  }
  // A knowledge LLM has no send or post tool at all.
  if (kind !== 'mutation' || writing) return { ok: false, code: 'CAPABILITY_UNAVAILABLE' };
  const parsed = SendText.safeParse(args);
  if (!parsed.success) return { ok: false, code: 'CAPABILITY_UNAVAILABLE' };
  const text = Object.fromEntries(Object.entries(args).filter(([key]) => key !== 'attachments'));
  const files: PendingAttachment[] = [];
  const named = [...new Set(parsed.data.attachments ?? [])];
  if (named.length) {
    if (!attachments || !attachmentsSupported(binding.target.provider)) return { ok: false, code: 'ATTACHMENT_UNSUPPORTED' };
    for (const file of named) {
      try { files.push(await attachments.inspect(file, 'llm', replyFolder)); }
      catch (error) { return { ok: false, code: `ATTACHMENT_${error instanceof Error ? error.message : 'NOT_FOUND'}`, file }; }
    }
    const over = attachments.checkLimits(files);
    if (over) return { ok: false, code: `ATTACHMENT_${over}`, file: '' };
  }
  const send = pending.offer({ binding, operationId, toolName, arguments: text }, binding.target.provider, files);
  return send ? { ok: true, status: 'AWAITING_USER_CONFIRMATION' } : { ok: false, code: 'ALREADY_SENDING' };
}
