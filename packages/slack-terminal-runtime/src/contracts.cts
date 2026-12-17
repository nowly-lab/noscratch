import { z } from "zod";
import { ReplyContext, WorkspaceFolder } from "./reply-contracts.cjs";
import {Provider,Preferences,Role} from './reply-preferences-contracts.cjs';
import { KnowledgeDraft, KnowledgeIndexEntry, KnowledgeStart } from './knowledge-contracts.cjs';
import type { PendingSend as PendingSendValue, ReplyMeta as ReplyMetaValue, Command as CommandValue, Session as SessionValue, Snapshot as SnapshotValue, Response as ResponseValue, TerminalEvent, ManagementEvent as ManagementEventValue, ServerEvent as ServerEventValue } from "./types.cjs";
const id = z.string().min(1).max(128);
const base = { appId: id };
const target = { ...base, sessionId: id, generation: id };
const size = { cols: z.number().int().min(2).max(300), rows: z.number().int().min(1).max(150) };
export const Command: z.ZodType<CommandValue> = z.discriminatedUnion("op", [
  z.strictObject({op:z.literal("reply-readiness"),...base,provider:Provider,llm:z.enum(["claude","codex"]).optional()}),
  z.strictObject({op:z.literal("reply-preferences"),...base,provider:Provider,preferences:Preferences.optional()}),
  z.strictObject({ op: z.literal("choose-directory"), ...base, requestId: id }),
  // Saves text as knowledge directly; kept for 0.6.11 extensions (newer ones start a knowledge LLM).
  z.strictObject({ op: z.literal("knowledge-save"), ...base, requestId: id, knowledge: KnowledgeDraft }),
  z.strictObject({ op: z.literal("reply-start"), ...base, requestId: id, issuedAt: z.number().int().nonnegative(), captureId: id, context: ReplyContext }),
  // A message's bookmark: starts an LLM that writes a knowledge entry with the user; saved only on 「保存」.
  z.strictObject({ op: z.literal("knowledge-start"), ...base, requestId: id, issuedAt: z.number().int().nonnegative(), captureId: id, context: ReplyContext, knowledge: KnowledgeStart }),
  z.strictObject({ op: z.literal("workspace-folder"), ...base, requestId: id, workspace: WorkspaceFolder, cwd: z.string().min(1).max(4096).optional() }),
  z.strictObject({ op: z.literal("list"), ...base }),
  z.strictObject({
    op: z.literal("create"),
    ...base,
    requestId: id,
    cwd: z.string().min(1).max(4096),
    codexPrompt: z.string().min(1).max(64000).optional(),
    replyLlm:z.enum(["claude","codex"]).optional(),replyRoles:z.array(Role).min(1).max(20).optional(),
    title: z.string().min(1).max(100),
  }),
  z.strictObject({
    op: z.literal("attach"),
    ...target,
    since: z.number().int().nonnegative().optional(),
  }),
  z.strictObject({ op: z.literal("detach"), ...target }),
  z.strictObject({ op: z.literal("control"), ...target }),
  z.strictObject({ op: z.literal("release"), ...target }),
  z.strictObject({ op: z.literal("interaction"), ...target }),
  z.strictObject({ op: z.literal("input"), ...target, data: z.string().max(65536) }),
  z.strictObject({ op: z.literal("resize"), ...target, ...size }),
  z.strictObject({ op: z.literal("stop"), ...target, requestId: id }),
  z.strictObject({ op: z.literal("reply-list"), ...base }),
  z.strictObject({ op: z.literal("pending-send-confirm"), ...base, sessionId: id, sendId: id, text: z.string().max(40000), attachmentIds: z.array(id).max(10).optional() }),
  z.strictObject({ op: z.literal("pending-send-attach"), ...base, sessionId: id, sendId: id, paths: z.array(z.string().min(1).max(4096)).min(1).max(10) }),
  z.strictObject({ op: z.literal("pending-send-detach"), ...base, sessionId: id, sendId: id, attachmentId: id }),
  z.strictObject({ op: z.literal("pending-send-cancel"), ...base, sessionId: id, sendId: id }),
  z.strictObject({ op: z.literal("reply-focus-tab"), ...base, sessionId: id }),
  z.strictObject({ op: z.literal("reply-reveal"), ...target }),
]);
// Event types the server sends only to management connections (the Mac app).
// One encrypted management/extension WebSocket frame. Sized for the 40,000-character
// pending-send text even when every character is JSON-escaped (6 bytes) before sealing and base64.
export const MANAGEMENT_FRAME_BYTES = 512 * 1024;
export const MANAGEMENT_EVENT_TYPES = ["reply-meta", "pending-send", "send-result", "reveal"] as const;
const replyProvider = z.enum(["slack", "chatwork", "gmail", "x", "teams"]);
export const ReplyMeta: z.ZodType<ReplyMetaValue> = z.strictObject({
  sessionId: id, generation: id, provider: replyProvider,
  workspaceName: z.string().max(200), conversationLabel: z.string().max(200),
  llm: z.enum(["claude", "codex"]), startedAt: z.number(), xMode: z.enum(["reply", "quote", "post"]).optional(),
  resumedAt: z.number().optional(), purpose: z.literal("knowledge").optional(),
});
export const PendingSend: z.ZodType<PendingSendValue> = z.strictObject({
  sendId: id, sessionId: id, provider: replyProvider, toolName: z.string().min(1).max(128),
  text: z.string().max(40000), maxLength: z.number().int().positive(),
  state: z.enum(["waiting", "sending"]), createdAt: z.number(),
  attachments: z.array(z.strictObject({
    attachmentId: id, name: z.string().min(1).max(1024), path: z.string().min(1).max(4096),
    size: z.number().int().positive(), source: z.enum(["llm", "user"]),
  })).max(10),
  maxAttachments: z.number().int().nonnegative(), maxAttachmentBytes: z.number().int().nonnegative(),
});
export const Session: z.ZodType<SessionValue> = z.strictObject({
  id,
  generation: id,
  title: z.string(),
  cwd: z.string(),
  state: z.enum(["running", "exited"]),
  exitCode: z.number().nullable(),
  controller: z.string().nullable(),
  cols: z.number(),
  rows: z.number(),
  sequence: z.number(),
});
export const Snapshot: z.ZodType<SnapshotValue> = z.strictObject({
  mode: z.enum(["snapshot", "replay"]),
  session: Session,
  sequence: z.number(),
  ansi: z.string(),
});
const Value = z.union([
  z.strictObject({provider:Provider,preferences:Preferences,engine:z.strictObject({llm:z.enum(['claude','codex']),state:z.enum(['ready','app_required','install_required','login_required','update_required']),code:z.string().nullable()})}),
  z.strictObject({provider:Provider,preferences:Preferences}),
  z.strictObject({ knowledge: KnowledgeIndexEntry, created: z.boolean() }),
  z.strictObject({ cwd: z.string().nullable() }),
  z.strictObject({ workspaceId: id, cwd: z.string() }),
  Session,
  Snapshot,
  z.strictObject({ appId: id, sessions: z.array(Session) }),
  z.strictObject({ replies: z.array(ReplyMeta), pending: z.array(PendingSend) }),
  z.null(),
]);
export const Response: z.ZodType<ResponseValue> = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), value: Value }),
  z.strictObject({ ok: z.literal(false), code: z.string(), message: z.string() }),
]);
export const Event: z.ZodType<TerminalEvent> = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("removed"), sessionId: id, generation: id, reason: z.enum(["idle", "stopped"]) }),
  z.strictObject({ type: z.literal("session"), session: Session }),
  z.strictObject({
    type: z.literal("output"),
    sessionId: id,
    generation: id,
    sequence: z.number(),
    data: z.string(),
  }),
  z.strictObject({ type: z.literal("reset"), sessionId: id, generation: id }),
]);

export const ManagementEvent: z.ZodType<ManagementEventValue> = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("reply-meta"), meta: ReplyMeta }),
  z.strictObject({ type: z.literal("pending-send"), sessionId: id, send: PendingSend.nullable() }),
  z.strictObject({ type: z.literal("send-result"), sessionId: id, sendId: id, ok: z.boolean(), code: z.string().nullable() }),
  z.strictObject({ type: z.literal("reveal"), sessionId: id }),
]);
// What a management connection (the Mac app) can receive.
export const ServerEvent: z.ZodType<ServerEventValue> = z.union([Event, ManagementEvent]);
