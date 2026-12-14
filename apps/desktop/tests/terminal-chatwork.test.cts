import { test } from "node:test";
import * as assert from "node:assert/strict";
import { createRequire } from "node:module";
import { ReplyContext } from "@slack-terminal/runtime/reply-contracts";
import { replyPrompt } from "@slack-terminal/runtime/replies";
import { isRecord } from "./helpers/transpiled-module.cjs";

function isContentScripts(value: unknown): value is { contentScriptSource: (file: string) => unknown } {
  return isRecord(value) && typeof value.contentScriptSource === "function";
}
// Emitted from apps/browser-extension/terminal/content-scripts.cts by its own tsconfig.
const contentScripts: unknown = createRequire(__filename)("../../browser-extension/terminal/content-scripts.cjs");
function contentScriptSource(file: string): string {
  if (!isContentScripts(contentScripts)) throw new TypeError("content-scripts.cjs must export contentScriptSource");
  const source = contentScripts.contentScriptSource(file);
  if (typeof source !== "string") throw new TypeError("contentScriptSource must return a string");
  return source;
}

// The page global installed by chatwork-context.js; its results are validated by ReplyContext below.
interface ChatworkReplyCapture {
  rows: string;
  read(row: unknown): unknown;
  capture(row: unknown, current: () => boolean): Promise<unknown>;
}
function isChatworkReplyCapture(value: unknown): value is ChatworkReplyCapture {
  return isRecord(value) && typeof value.rows === "string" && typeof value.read === "function" && typeof value.capture === "function";
}

test("Chatwork capture keeps large IDs as strings, room boundary and partial history", async (t) => {
  const { Window } = await import("happy-dom");
  const w = new Window({ url: "https://www.chatwork.com/#!rid900000001" });
  t.after(() => w.happyDOM.close());
  w.document.body.innerHTML =
    '<div class="_message" data-mid="1000000000000000001" data-rid="900000001"><p data-testid="timeline_user-name">Author</p><pre>Earlier</pre></div><div class="_message" data-mid="2154944676384604160" data-rid="900000001"><p data-testid="timeline_user-name">Sender</p><pre>Selected <span class="_replyMessage" data-mid="1000000000000000001">reply</span></pre></div><div class="_message" data-mid="2154944676384604161" data-rid="999"><pre>Other room</pre></div>';
  w.eval(contentScriptSource("chatwork-context.js"));
  const a: unknown = Reflect.get(w, "chatworkReplyCapture");
  if (!isChatworkReplyCapture(a)) throw new TypeError("chatwork-context.js must install chatworkReplyCapture");
  const rows = w.document.querySelectorAll(a.rows);
  assert.equal(a.read(rows[2]), null);
  assert.equal(a.read(w.document.querySelector("._replyMessage")), null);
  const captured = await a.capture(rows[1], () => true);
  assert.equal(ReplyContext.safeParse(captured).success, true);
  const c = ReplyContext.parse(captured);
  assert.equal(c.messageTs, "2154944676384604160");
  assert.equal(c.messages.length, 2);
  assert.equal(c.completeness, "partial");
  assert.equal(c.workspaceId, "CW900000001");
  assert.equal(ReplyContext.safeParse({ ...c, channelId: "999" }).success, false);
  assert.equal(ReplyContext.safeParse({ ...c, messageTs: "900" }).success, false);
  const p = replyPrompt(c);
  assert.match(p, /chatwork__send_message/);
  assert.match(p, /operationId/);
  assert.match(p, /text（確定本文）/);
  assert.match(p, /返信先は認証済み/);
  assert.doesNotMatch(p, /slack__send_message/);
  for (const label of ["同期", "同僚", "上司・雇用主", "ターミナル"]) assert.ok(p.includes(label));
  w.location.hash = "!rid999";
  await assert.rejects(a.capture(rows[1], () => true));
});
test("Slack receives selected relationship roles without Chatwork routing", () => {
  const c = {
    workspaceId: "T000001",
    workspaceName: "Slack",
    channelId: "C000001",
    messageTs: "1720000000.000001",
    threadTs: "1720000000.000001",
    messages: [{ ts: "1720000000.000001", author: "a", text: "b" }],
    completeness: "partial",
    note: "",
  };
  assert.equal(ReplyContext.safeParse(c).success, true);
  const p = replyPrompt(ReplyContext.parse(c));
  assert.match(p, /ターミナル/);
  assert.doesNotMatch(p, /noscratch.reply.v1|noscratch__present_replies|ポップアップ/);
  assert.match(p, /slack__send_message/);
  assert.doesNotMatch(p, /chatwork__send_message/);
});
