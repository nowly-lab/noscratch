import type { Llm, ReplyMeta, Session } from "./types";

// Sidebar model: sessions grouped by the service they reply on, in a fixed
// order. Sessions with no reply meta (or a meta from an older generation)
// belong to その他.
export type GroupId = ReplyMeta["provider"] | "other";
export type SessionRow = { session: Session; meta: ReplyMeta | null };
export type SessionGroup = { id: GroupId; label: string; count: number; collapsed: boolean; rows: SessionRow[] };

const GROUPS: readonly { id: GroupId; label: string }[] = [
  { id: "slack", label: "Slack" },
  { id: "chatwork", label: "Chatwork" },
  { id: "gmail", label: "Gmail" },
  { id: "x", label: "X" },
  { id: "teams", label: "Teams" },
  { id: "other", label: "その他" },
];

export function groupSessions(sessions: Session[], replies: ReplyMeta[]): SessionGroup[] {
  const metas = new Map(replies.map(meta => [meta.sessionId, meta]));
  const rows = sessions.map((session, index) => {
    const meta = metas.get(session.id);
    return { row: { session, meta: meta && meta.generation === session.generation ? meta : null }, index };
  });
  // Newest first: by start time when known, otherwise by arrival order.
  rows.sort((a, b) => (b.row.meta?.startedAt ?? 0) - (a.row.meta?.startedAt ?? 0) || b.index - a.index);
  return GROUPS.map(({ id, label }) => {
    const members = rows.filter(({ row }) => (row.meta?.provider ?? "other") === id).map(({ row }) => row);
    return { id, label, count: members.length, collapsed: members.length === 0, rows: members };
  });
}

export const llmName = (llm: Llm): string => (llm === "claude" ? "Claude Code" : "Codex");

export function relativeAge(startedAt: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - startedAt) / 60_000);
  if (minutes < 1) return "たった今";
  if (minutes < 60) return `${minutes}分前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}時間前`;
  return `${Math.floor(hours / 24)}日前`;
}

// "#design · Acme 開発"; the workspace is omitted when it is the label itself.
// A knowledge LLM says so, so it never reads like the reply of the same message.
export const replyName = (meta: ReplyMeta): string =>
  (meta.purpose === "knowledge" ? "ナレッジ · " : "") +
  (meta.workspaceName && meta.workspaceName !== meta.conversationLabel ? `${meta.conversationLabel} · ${meta.workspaceName}` : meta.conversationLabel);

// The row's second line: LLM, whether it came back after a restart, and its age (or that it ended).
export function rowDetail(session: Session, meta: ReplyMeta | null, now: number): string {
  if (!meta) return session.state === "exited" ? "終了" : "実行中";
  if (session.state === "exited") return `${llmName(meta.llm)} · 終了`;
  return [llmName(meta.llm), meta.resumedAt === undefined ? null : "再開", relativeAge(meta.startedAt, now)].filter(Boolean).join(" · ");
}

// Shown above the terminal after a restart brought replies back; null when none did.
export function resumedNotice(sessions: Session[], replies: ReplyMeta[]): string | null {
  const count = replies.filter(meta => meta.resumedAt !== undefined && sessions.some(s => s.id === meta.sessionId && s.generation === meta.generation && s.state === 'running')).length;
  return count ? `サーバーの再起動前の返信 ${count} 件を続きから再開しました` : null;
}
