// Replies kept across a service restart (npx stopped, app updated, Mac restarted).
// Each running reply is saved with what starts it again in the same LLM conversation;
// the next service resumes them all. Never saved: the prompt, MCP tokens, file bytes.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { BoundTarget } from './reply-contracts.cjs';
import { Role } from './reply-preferences-contracts.cjs';
import { KNOWLEDGE_SAVE_TOOL, KnowledgeSource } from './knowledge-contracts.cjs';
import type { ReplyBindings } from './reply-bindings.cjs';
import type { ReplyDirectory } from './reply-directory.cjs';
import type { PendingSends, SavedPending } from './pending-sends.cjs';
import type { RestorableReply, RestoreRequest } from './sessions.cjs';
import type { BindingInput } from './sessions.cjs';
import type { Command, ManagementEvent, ReplyMeta, Response } from './types.cjs';
import type { ToolMode } from './tool-mode.cjs';

export const SAVED_REPLIES_MAX = 24;
const provider = z.enum(['slack', 'chatwork', 'gmail', 'x', 'teams']);
const SavedFile = z.strictObject({
  attachmentId: z.string().min(1).max(128), name: z.string().min(1).max(1024), path: z.string().min(1).max(4096),
  size: z.number().int().positive(), sha256: z.string().regex(/^[a-f0-9]{64}$/), source: z.enum(['llm', 'user']),
});
const SavedPendingSchema: z.ZodType<SavedPending> = z.strictObject({
  sendId: z.string().min(1).max(128), provider, toolName: z.string().min(1).max(128), text: z.string().max(40000),
  createdAt: z.number(), attempt: z.number().int().nonnegative(),
  files: z.array(SavedFile).max(10),
});
const SavedReplySchema = z.strictObject({
  sessionId: z.string().uuid(), title: z.string().max(300), cwd: z.string().min(1).max(4096), llm: z.enum(['claude', 'codex']),
  roles: z.array(Role).min(1).max(20), conversationId: z.string().min(1).max(200),
  target: BoundTarget, tabId: z.number().int().positive(), principal: z.string().min(1).max(128),
  knowledge: KnowledgeSource.optional(),
  // How the LLM was told to hand over its text (tool-mode.cts); missing in records from before it.
  toolMode: z.enum(['mcp', 'files']).optional(),
  meta: z.strictObject({
    provider, workspaceName: z.string().max(200), conversationLabel: z.string().max(200), startedAt: z.number(),
    xMode: z.enum(['reply', 'quote', 'post']).optional(), purpose: z.literal('knowledge').optional(),
  }),
  pending: SavedPendingSchema.nullable(),
});
const SavedReplies = z.strictObject({ version: z.literal(1), replies: z.array(SavedReplySchema).max(SAVED_REPLIES_MAX) });
export type SavedReply = z.infer<typeof SavedReplySchema>;

// Every allowed reply at its largest (roles, waiting text and file names, all JSON-escaped) is
// under 0.8 MB, so 24 of them fit; the file is still read with the private-file checks.
export const SAVED_BYTES_MAX = 32 * 1024 * 1024;
const owned = (file: string): boolean => {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info) return false;
  if (info.isSymbolicLink() || !info.isFile() || info.size > SAVED_BYTES_MAX || (process.getuid && info.uid !== process.getuid())) throw Error('UNSAFE_FILE');
  return true;
};
export type ReplySessionStore = { load(): SavedReply[]; save(replies: SavedReply[]): boolean };
// Errors are reported as fixed codes: a parse error can quote private text.
export function createReplySessionStore({ profile, onError = code => console.error('[noscratch-runtime] Saved replies:', code) }: { profile: string; onError?: (code: 'UNREADABLE' | 'WRITE_FAILED') => void }): ReplySessionStore {
  const file = path.join(profile, 'reply-sessions.json');
  let written: string | null = null;
  return {
    load() {
      try {
        if (!owned(file)) return [];
        const raw = fs.readFileSync(file, 'utf8');
        written = raw;
        return SavedReplies.parse(JSON.parse(raw)).replies;
      } catch {
        // An unreadable file never stops the service; it is replaced on the next save.
        onError('UNREADABLE');
        return [];
      }
    },
    // False when the snapshot could not be written whole: updates then wait.
    save(replies) {
      try {
        // One reply that no longer fits the saved shape is left out, not all of them.
        const valid = replies.slice(0, SAVED_REPLIES_MAX).flatMap(reply => { const parsed = SavedReplySchema.safeParse(reply); return parsed.success ? [parsed.data] : []; });
        const value = JSON.stringify({ version: 1, replies: valid }), complete = valid.length === replies.length;
        if (value === written) return complete;
        if (Buffer.byteLength(value) > SAVED_BYTES_MAX) throw Error('TOO_LARGE');
        // A link, a folder or someone else's file in its place fails the save (updates then wait).
        owned(file);
        const temp = file + '.' + randomUUID();
        try {
          fs.writeFileSync(temp, value, { flag: 'wx', mode: 0o600 });
          fs.renameSync(temp, file);
        } finally { fs.rmSync(temp, { force: true }); }
        written = value;
        return complete;
      } catch {
        onError('WRITE_FAILED');
        return false;
      }
    },
  };
}

// The saved form of the running replies right now.
export function savedReplies({ restorable, metas, pending, toolMode = 'mcp' }: { restorable: RestorableReply[]; metas: ReplyMeta[]; pending: (sessionId: string) => SavedPending | null; toolMode?: ToolMode }): SavedReply[] {
  return restorable.flatMap((reply): SavedReply[] => {
    const meta = metas.find(entry => entry.sessionId === reply.sessionId);
    if (!meta) return [];
    const { provider, workspaceName, conversationLabel, startedAt, xMode, purpose } = meta;
    return [{ ...reply, toolMode, meta: { provider, workspaceName, conversationLabel, startedAt, ...(xMode ? { xMode } : {}), ...(purpose ? { purpose } : {}) }, pending: pending(reply.sessionId) }];
  });
}

export type RestoreManager = {
  appId: string;
  createReplySession(clientId: string, command: Command, binding: BindingInput, principal: string, restore: RestoreRequest): Promise<Response>;
  publish(event: ManagementEvent): void;
};
// Starts every saved reply again in its own conversation, under the same session id and
// principal, with a fresh reply credential for the saved target. A reply that cannot start
// (its folder or LLM conversation is gone) is left out, and so is one started in the other tool
// mode: its LLM was told to use tools this service does not give it. Returns how many came back.
export async function restoreReplies({ saved, manager, bindings, pending, directory, now, active = () => true, toolMode = 'mcp' }: {
  saved: SavedReply[]; manager: RestoreManager; bindings: Pick<ReplyBindings, 'registerCapture'>;
  pending: Pick<PendingSends, 'restore'>; directory: ReplyDirectory; now: () => number; active?: () => boolean; toolMode?: ToolMode;
}): Promise<number> {
  let restored = 0;
  for (const reply of saved) {
    if (!active()) break;
    if ((reply.toolMode ?? 'mcp') !== toolMode) continue;
    try {
      const credentialRef = bindings.registerCapture({ target: reply.target, tabId: reply.tabId, principal: reply.principal, expiresAt: now() + 60_000 });
      const response = await manager.createReplySession('restore', {
        op: 'create', appId: manager.appId, requestId: randomUUID(), cwd: reply.cwd, title: reply.title, replyLlm: reply.llm, replyRoles: reply.roles,
      }, { target: reply.target, credentialRef, tabId: reply.tabId, ...(reply.knowledge ? { knowledge: reply.knowledge } : {}) }, reply.principal, { sessionId: reply.sessionId, conversation: { id: reply.conversationId, resume: true } });
      const value = response.ok ? response.value : null;
      if (value === null || !('generation' in value) || !('id' in value)) continue;
      const meta: ReplyMeta = { ...reply.meta, sessionId: value.id, generation: value.generation, llm: reply.llm, resumedAt: now() };
      directory.record(meta);
      manager.publish({ type: 'reply-meta', meta });
      // Only a waiting send of the session's own kind: a save for a knowledge LLM, a provider send for a reply.
      if (reply.pending && (reply.pending.toolName === KNOWLEDGE_SAVE_TOOL) === !!reply.knowledge) pending.restore({ sessionId: value.id, target: reply.target, tabId: reply.tabId }, reply.pending);
      restored++;
    } catch (error) {
      console.error('[noscratch-runtime] Saved reply did not resume', error instanceof Error ? error.message : String(error));
    }
  }
  return restored;
}
