// Replies kept across a service restart (npx stopped, app updated, Mac restarted).
// Each running reply is saved with what starts it again in the same LLM conversation;
// the next service resumes them all. Never saved: the prompt, MCP tokens, file bytes.
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { atomicWrite, readPrivate } from './descriptor.cjs';
import { BoundTarget } from './reply-contracts.cjs';
import { Role } from './reply-preferences-contracts.cjs';
import type { ReplyBindings } from './reply-bindings.cjs';
import type { ReplyDirectory } from './reply-directory.cjs';
import type { PendingSends, SavedPending } from './pending-sends.cjs';
import type { RestorableReply, RestoreRequest } from './sessions.cjs';
import type { BindingInput } from './sessions.cjs';
import type { Command, ManagementEvent, ReplyMeta, Response } from './types.cjs';

export const SAVED_REPLIES_MAX = 24;
const provider = z.enum(['slack', 'chatwork', 'gmail', 'x', 'teams']);
const SavedFile = z.strictObject({
  attachmentId: z.string().min(1).max(128), name: z.string().min(1).max(1024), path: z.string().min(1).max(4096),
  size: z.number().int().positive(), sha256: z.string().regex(/^[a-f0-9]{64}$/), source: z.enum(['llm', 'user']),
});
const SavedPendingSchema: z.ZodType<SavedPending> = z.strictObject({
  sendId: z.string().min(1).max(128), provider, toolName: z.string().min(1).max(128), text: z.string().max(40000),
  createdAt: z.number(), attempt: z.number().int().nonnegative(), operationId: z.string().min(1).max(128).optional(),
  files: z.array(SavedFile).max(10),
});
const SavedReplySchema = z.strictObject({
  sessionId: z.string().uuid(), title: z.string().max(300), cwd: z.string().min(1).max(4096), llm: z.enum(['claude', 'codex']),
  roles: z.array(Role).min(1).max(20), conversationId: z.string().min(1).max(200),
  target: BoundTarget, tabId: z.number().int().positive(), principal: z.string().min(1).max(128),
  meta: z.strictObject({
    provider, workspaceName: z.string().max(200), conversationLabel: z.string().max(200), startedAt: z.number(),
    xMode: z.enum(['reply', 'quote', 'post']).optional(),
  }),
  pending: SavedPendingSchema.nullable(),
});
const SavedReplies = z.strictObject({ version: z.literal(1), replies: z.array(SavedReplySchema).max(SAVED_REPLIES_MAX) });
export type SavedReply = z.infer<typeof SavedReplySchema>;

export type ReplySessionStore = { load(): SavedReply[]; save(replies: SavedReply[]): void };
export function createReplySessionStore({ profile, onError = error => console.error('[noscratch-runtime] Saved replies unreadable', error) }: { profile: string; onError?: (error: unknown) => void }): ReplySessionStore {
  const file = path.join(profile, 'reply-sessions.json');
  let written: string | null = null;
  return {
    load() {
      try {
        const raw = readPrivate(file);
        if (raw === null) return [];
        written = raw;
        return SavedReplies.parse(JSON.parse(raw)).replies;
      } catch (error) {
        // An unreadable file never stops the service; it is replaced on the next save.
        onError(error);
        return [];
      }
    },
    save(replies) {
      const value = JSON.stringify(SavedReplies.parse({ version: 1, replies: replies.slice(0, SAVED_REPLIES_MAX) }));
      if (value === written) return;
      atomicWrite(file, value);
      written = value;
    },
  };
}

// The saved form of the running replies right now.
export function savedReplies({ restorable, metas, pending }: { restorable: RestorableReply[]; metas: ReplyMeta[]; pending: (sessionId: string) => SavedPending | null }): SavedReply[] {
  return restorable.flatMap((reply): SavedReply[] => {
    const meta = metas.find(entry => entry.sessionId === reply.sessionId);
    if (!meta) return [];
    const { provider, workspaceName, conversationLabel, startedAt, xMode } = meta;
    return [{ ...reply, meta: { provider, workspaceName, conversationLabel, startedAt, ...(xMode ? { xMode } : {}) }, pending: pending(reply.sessionId) }];
  });
}

export type RestoreManager = {
  appId: string;
  createReplySession(clientId: string, command: Command, binding: BindingInput, principal: string, restore: RestoreRequest): Promise<Response>;
  publish(event: ManagementEvent): void;
};
// Starts every saved reply again in its own conversation, under the same session id and
// principal, with a fresh reply credential for the saved target. A reply that cannot start
// (its folder or LLM conversation is gone) is left out. Returns how many came back.
export async function restoreReplies({ saved, manager, bindings, pending, directory, now }: {
  saved: SavedReply[]; manager: RestoreManager; bindings: Pick<ReplyBindings, 'registerCapture'>;
  pending: Pick<PendingSends, 'restore'>; directory: ReplyDirectory; now: () => number;
}): Promise<number> {
  let restored = 0;
  for (const reply of saved) {
    try {
      const credentialRef = bindings.registerCapture({ target: reply.target, tabId: reply.tabId, principal: reply.principal, expiresAt: now() + 60_000 });
      const response = await manager.createReplySession('restore', {
        op: 'create', appId: manager.appId, requestId: randomUUID(), cwd: reply.cwd, title: reply.title, replyLlm: reply.llm, replyRoles: reply.roles,
      }, { target: reply.target, credentialRef, tabId: reply.tabId }, reply.principal, { sessionId: reply.sessionId, conversation: { id: reply.conversationId, resume: true } });
      const value = response.ok ? response.value : null;
      if (value === null || !('generation' in value) || !('id' in value)) continue;
      const meta: ReplyMeta = { ...reply.meta, sessionId: value.id, generation: value.generation, llm: reply.llm, resumedAt: now() };
      directory.record(meta);
      manager.publish({ type: 'reply-meta', meta });
      if (reply.pending) pending.restore({ sessionId: value.id, target: reply.target, tabId: reply.tabId }, reply.pending);
      restored++;
    } catch (error) {
      console.error('[noscratch-runtime] Saved reply did not resume', error instanceof Error ? error.message : String(error));
    }
  }
  return restored;
}
