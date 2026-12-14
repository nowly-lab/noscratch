import { z } from "zod";
import type { ReplyContext as ReplyContextValue, BoundTarget as BoundTargetValue, WorkspaceFolder as WorkspaceFolderValue } from "./types.cjs";
const slackId = z.string().regex(/^[A-Z][A-Z0-9]{5,30}$/);
const timestamp = z.string().regex(/^\d{10,16}\.\d{6}$/);
const Message = z.strictObject({ ts: timestamp, author: z.string().max(200), text: z.string().max(16000) });
const SlackContext = z.strictObject({
  workspaceId: slackId, workspaceName: z.string().max(200), channelId: slackId.nullable(),
  messageTs: timestamp, threadTs: timestamp, messages: z.array(Message).min(1).max(200),
  completeness: z.enum(["complete", "partial"]), note: z.string().max(500),
 });
const numericId = z.string().regex(/^\d{1,30}$/);
const ChatworkContext = z.strictObject({
  provider: z.literal("chatwork"), workspaceId: z.string().regex(/^CW\d{1,20}$/), workspaceName:z.string().max(200), channelId:z.string().regex(/^\d{1,20}$/),
  messageTs:numericId, threadTs:numericId, messages:z.array(z.strictObject({ts:numericId,author:z.string().max(200),text:z.string().max(16000)})).min(1).max(200),
  completeness:z.enum(["complete","partial"]),note:z.string().max(500),
}).refine(c=>c.workspaceId === "CW"+c.channelId && c.threadTs === c.messageTs,"Chatwork target mismatch");
const gmailId=z.string().regex(/^[a-f0-9]{8,32}$/);
const GmailContext=z.strictObject({
 provider:z.literal("gmail"),workspaceId:z.string().regex(/^GM[A-F0-9]{24}$/),workspaceName:z.string().max(200),accountEmail:z.email().max(254),sourceUrl:z.url().max(2048).refine(s=>{const u=new URL(s);return u.origin==='https://mail.google.com' && /^\/mail\/u\/\d+\//.test(u.pathname);}),subject:z.string().max(500),
 channelId:gmailId,threadTs:gmailId,messageTs:gmailId,messages:z.array(z.strictObject({ts:gmailId,author:z.string().max(200),text:z.string().max(16000)})).min(1).max(200),completeness:z.enum(["complete","partial"]),note:z.string().max(500),
}).refine(c=>c.channelId===c.threadTs,"Gmail thread mismatch");
const xPostId=z.string().regex(/^\d{1,25}$/);
const xWorkspace=z.string().regex(/^XA[A-F0-9]{24}$/);
// Mode is fixed by the clicked button and travels as threadTs, so the bound
// target cannot be switched between reply, quote and post later.
export const XContext=z.strictObject({
 provider:z.literal("x"),mode:z.enum(["reply","quote","post"]),workspaceId:xWorkspace,workspaceName:z.string().max(200),accountHandle:z.string().regex(/^[A-Za-z0-9_]{1,15}$/),
 channelId:z.union([xPostId,z.literal("home")]),threadTs:z.enum(["reply","quote","post"]),messageTs:z.union([xPostId,z.literal("home")]),
 messages:z.array(z.strictObject({ts:xPostId,author:z.string().max(200),text:z.string().max(16000)})).max(200),
 memo:z.string().max(1000).optional(),completeness:z.enum(["complete","partial"]),note:z.string().max(500),
}).refine(c=>c.threadTs===c.mode,"X mode mismatch")
 .refine(c=>c.mode==="post"
   ?c.channelId==="home"&&c.messageTs==="home"&&c.messages.length===0
   :c.channelId===c.messageTs&&c.messageTs!=="home"&&c.memo===undefined&&c.messages.some(m=>m.ts===c.messageTs),"X target mismatch");
// Personal Microsoft Teams (teams.live.com). Chats are flat: the chat id is the
// conversation and the thread. Only server message ids (13-digit epoch ms) are
// targets; a just-sent message briefly has a longer client id.
const teamsChat=z.string().regex(/^(48:notes|19:[A-Za-z0-9._@:-]{1,200})$/);
const teamsMessage=z.string().regex(/^\d{13}$/);
const teamsWorkspace=z.string().regex(/^TM[A-F0-9]{24}$/);
export const TeamsContext=z.strictObject({
 provider:z.literal("teams"),workspaceId:teamsWorkspace,workspaceName:z.string().max(200),accountId:z.string().regex(/^8:live:[A-Za-z0-9._-]{1,120}$/),
 channelId:teamsChat,threadTs:teamsChat,messageTs:teamsMessage,
 messages:z.array(z.strictObject({ts:teamsMessage,author:z.string().max(200),text:z.string().max(16000)})).min(1).max(200),
 completeness:z.enum(["complete","partial"]),note:z.string().max(500),
}).refine(c=>c.channelId===c.threadTs,"Teams chat mismatch");
export const ReplyContext: z.ZodType<ReplyContextValue> = z.union([SlackContext,ChatworkContext,GmailContext,XContext,TeamsContext])
  .refine(c => ("provider" in c && c.provider === "x") || c.messages.some(m => m.ts === c.messageTs), "Selected message missing")
  .refine(c => JSON.stringify(c).length <= 48000 && new TextEncoder().encode(JSON.stringify(c)).length <= 85000, "Thread too large");
export const WorkspaceFolder: z.ZodType<WorkspaceFolderValue> = z.strictObject({ workspaceId: z.union([slackId,z.string().regex(/^CW\d{1,20}$/),z.string().regex(/^GM[A-F0-9]{24}$/),xWorkspace,teamsWorkspace]), workspaceName: z.string().max(200) });
export const BoundTarget = z.strictObject({
  provider: z.enum(['slack','chatwork','gmail','x','teams']),
  connectionId: z.string().min(1).max(128), workspaceId: z.string().min(1).max(128),
  accountId: z.string().min(1).max(254), conversationId: z.string().min(1).max(128),
  threadId: z.string().min(1).max(128), messageId: z.string().min(1).max(128),
}) satisfies z.ZodType<BoundTargetValue>;
