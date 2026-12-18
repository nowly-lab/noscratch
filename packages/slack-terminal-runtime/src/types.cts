// Browser-safe, type-only protocol model shared by the runtime, desktop renderer
// and terminal extension. Keep this module free of Node or SDK types.
import type { ReplyPreferences, ReplyProvider, ReplyRole } from "./reply-preferences-contracts.cjs";
import type { KnowledgeDraft, KnowledgeIndexEntry, KnowledgeStart } from "./knowledge-contracts.cjs";
export type { ReplyPreferences, ReplyProvider, ReplyRole };
export type ReplyMessage = { ts: string; author: string; text: string };
type Context = {
  workspaceId: string; workspaceName: string; channelId: string | null;
  messageTs: string; threadTs: string; messages: ReplyMessage[];
  completeness: "complete" | "partial"; note: string;
};
export type ReplyContext = Context & (
  | { provider?: never }
  | { provider: "chatwork"; channelId: string }
  | { provider: "gmail"; channelId: string; accountEmail: string; sourceUrl: string; subject: string }
  | { provider: "x"; channelId: string; mode: "reply" | "quote" | "post"; accountHandle: string; memo?: string }
  | { provider: "teams"; channelId: string; accountId: string }
);
// No-MCP mode: the folder a reply LLM writes its text to, and its files (outbox.cts).
export type OutboxFiles = { dir: string; send: string; attachments: string; knowledge: string; result: string; knowledgeDir: string };
export type BoundTarget = {
  provider: 'slack' | 'chatwork' | 'gmail' | 'x' | 'teams'; connectionId: string; workspaceId: string;
  accountId: string; conversationId: string; threadId: string; messageId: string;
};
export type ReplyBinding = { sessionId: string; target: Readonly<BoundTarget>; credentialRef: string };
export type Activity = 'input' | 'interaction' | 'turn-start' | 'turn-end' | 'tool-start' | 'tool-end';
export type Llm = "claude" | "codex";
export type LlmState = "ready" | "app_required" | "install_required" | "login_required" | "update_required";
export type LlmReadiness = { llm: Llm; state: LlmState; code: string | null };
export type Session = {
  id: string;
  generation: string;
  title: string;
  cwd: string;
  state: "running" | "exited";
  exitCode: number | null;
  controller: string | null;
  cols: number;
  rows: number;
  sequence: number;
};
export type Target = { sessionId: string; generation: string };
// Management-only reply data. The extension's strict Session never carries it.
export type ReplyMeta = {
  sessionId: string; generation: string;
  provider: BoundTarget['provider'];
  workspaceName: string; conversationLabel: string;
  llm: Llm; startedAt: number; xMode?: 'reply' | 'quote' | 'post';
  // Set for an LLM started from a message's bookmark to write a knowledge entry.
  purpose?: 'knowledge';
  // Set when the reply was started again after a service restart.
  resumedAt?: number;
};
// A file waiting to go with a send, as the Mac app shows it (no content digest).
export type AttachmentView = { attachmentId: string; name: string; path: string; size: number; source: 'llm' | 'user' };
export type PendingSend = {
  sendId: string; sessionId: string; provider: ReplyMeta['provider'];
  toolName: string; text: string; maxLength: number;
  state: 'waiting' | 'sending'; createdAt: number;
  // maxAttachments 0: this service cannot send files yet.
  attachments: AttachmentView[]; maxAttachments: number; maxAttachmentBytes: number;
};
export type ReplyList = { replies: ReplyMeta[]; pending: PendingSend[] };
export type WorkspaceFolder = { workspaceId: string; workspaceName: string };
export type Command = (
  | { op: "list" }
  | { op: "reply-readiness"; provider: ReplyProvider; llm?: Llm }
  | { op: "reply-preferences"; provider: ReplyProvider; preferences?: ReplyPreferences }
  | { op: "choose-directory"; requestId: string }
  | { op: "knowledge-save"; requestId: string; knowledge: KnowledgeDraft }
  | { op: "reply-start"; requestId: string; issuedAt: number; captureId: string; context: ReplyContext }
  | { op: "knowledge-start"; requestId: string; issuedAt: number; captureId: string; context: ReplyContext; knowledge: KnowledgeStart }
  | { op: "workspace-folder"; requestId: string; cwd?: string; workspace: WorkspaceFolder }
  | { op: "create"; requestId: string; cwd: string; title: string; codexPrompt?: string; replyLlm?: Llm; replyRoles?: ReplyRole[] }
  | ({ op: "attach"; since?: number } & Target)
  | ({ op: "detach" | "release" | "control" | "interaction" } & Target)
  | ({ op: "input"; data: string } & Target)
  | ({ op: "resize"; cols: number; rows: number } & Target)
  | ({ op: "stop"; requestId: string } & Target)
  | { op: "reply-list" }
  | { op: "pending-send-confirm"; sessionId: string; sendId: string; text: string; attachmentIds?: string[] }
  | { op: "pending-send-attach"; sessionId: string; sendId: string; paths: string[] }
  | { op: "pending-send-detach"; sessionId: string; sendId: string; attachmentId: string }
  | { op: "pending-send-cancel"; sessionId: string; sendId: string }
  | { op: "reply-focus-tab"; sessionId: string }
  | ({ op: "reply-reveal" } & Target)
) & { appId: string };
export type Snapshot = {
  mode: "snapshot" | "replay";
  session: Session;
  sequence: number;
  ansi: string;
};
export type ResponseValue =
  | { provider: ReplyProvider; preferences: ReplyPreferences; engine: LlmReadiness }
  | { provider: ReplyProvider; preferences: ReplyPreferences }
  | { knowledge: KnowledgeIndexEntry; created: boolean }
  | Session
  | Snapshot
  | { cwd: string | null }
  | { workspaceId: string; cwd: string }
  | { appId: string; sessions: Session[] }
  | ReplyList
  | null;
export type Failure = { ok: false; code: string; message: string };
export type Response =
  | { ok: true; value: ResponseValue }
  | Failure;
export type TerminalEvent =
  | { type: "removed"; sessionId: string; generation: string; reason: "idle" | "stopped" }
  | { type: "session"; session: Session }
  | { type: "output"; sessionId: string; generation: string; sequence: number; data: string }
  | { type: "reset"; sessionId: string; generation: string };
// Sent only to management connections (the Mac app); see MANAGEMENT_EVENT_TYPES.
// TerminalEvent stays the session-only shape that extensions parse strictly.
export type ManagementEvent =
  | { type: "reply-meta"; meta: ReplyMeta }
  | { type: "pending-send"; sessionId: string; send: PendingSend | null }
  | { type: "send-result"; sessionId: string; sendId: string; ok: boolean; code: string | null }
  | { type: "reveal"; sessionId: string };
export type ServerEvent = TerminalEvent | ManagementEvent;
export type Disposable = { dispose(): void };
export type PtyExit = { exitCode: number };
export type McpCredential = { endpoint: string; token: string };
export type Conversation = { id: string; resume: boolean };
export type PtyOptions = {
  mcp?: McpCredential; codexPath?: string; claudePath?: string; llm?: Llm;
  // No-MCP mode: no MCP credential; the LLM writes its text into this outbox (outbox.cts).
  outbox?: OutboxFiles;
  // The LLM's own conversation: Claude takes a chosen id (new or resumed); Codex resumes a known thread.
  conversation?: Conversation;
  name: string; cols: number; rows: number; cwd: string; env: Record<string, string>;
};
export type Pty = {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  onActivity?(listener: (event: { type: Activity }) => void): Disposable;
  // Called when an LLM learns its conversation id after starting (a new Codex thread).
  onConversation?(listener: (id: string) => void): Disposable;
  onData(listener: (data: string) => void): Disposable | void;
  onExit(listener: (event: PtyExit) => void): Disposable | void;
  pause?(): void;
  resume?(): void;
  enqueue?(prompt: string): Promise<void>;
  readonly closed?: PromiseLike<void>;
  readonly ready?: boolean;
  readonly failed?: boolean;
  // The id that resumes this LLM conversation later (Claude session id, Codex thread id), once known.
  readonly conversationId?: string;
};
export type SpawnPty = (file: string, args: string[], options: PtyOptions) => Pty;
export type SpawnReply = (prompt: string, options: PtyOptions) => Pty;
export type TeardownPhase = 'subscription' | 'pty' | 'output' | 'parser' | 'notification';
export type RuntimeDiagnostic =
  | { code: 'BUSY_UNKNOWN'; sessionId: string }
  | { code: 'TEARDOWN_FAILED'; sessionId: string; generation: string; phase: TeardownPhase; message: string; pending?: boolean }
  | { code: 'IDLE_SWEEP_FAILED'; message: string };
