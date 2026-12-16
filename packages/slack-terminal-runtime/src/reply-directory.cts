// Conversation facts captured when a reply session starts. The Mac app groups
// and labels sessions with them; the session itself stays unchanged.
import type { ReplyContext, ReplyMeta } from './types.cjs';
export type ReplyDirectory = {
  record(meta: ReplyMeta): void;
  remove(sessionId: string): void;
  list(): ReplyMeta[];
};
// Slack and Chatwork captures carry no channel or room name, so the workspace
// name stands in (a Chatwork workspace is one room).
export function conversationLabel(context: ReplyContext): string {
  if (context.provider === 'x') return '@' + context.accountHandle;
  if (context.provider === 'gmail') return context.subject.slice(0, 60) || context.workspaceName;
  return context.workspaceName || context.workspaceId;
}
export function createReplyDirectory(): ReplyDirectory {
  const replies = new Map<string, ReplyMeta>();
  return {
    record(meta) {
      const previous = replies.get(meta.sessionId);
      // Clicking the same message again reuses the session: keep when it started, the LLM that runs it
      // (the preference may have changed since) and its 再開 mark.
      if (previous?.generation !== meta.generation) { replies.set(meta.sessionId, meta); return; }
      const { resumedAt } = previous;
      replies.set(meta.sessionId, { ...meta, startedAt: previous.startedAt, llm: previous.llm, ...(resumedAt === undefined ? {} : { resumedAt }) });
    },
    remove(sessionId) { replies.delete(sessionId); },
    list: () => [...replies.values()],
  };
}
