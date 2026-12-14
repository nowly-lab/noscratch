import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import ts from "typescript";
import { replaceGlobal } from "./helpers/globals.cjs";
import { isRecord, loadTranspiled } from "./helpers/transpiled-module.cjs";

type Row = { key: string; provider: string; label: string; tab: "open" | "closed"; canReopen: boolean; pending?: boolean; unconfirmed?: boolean; problem?: string };
interface PanelModule { renderReplySessions(root: unknown, rows: Row[], send: (message: object) => Promise<unknown>): void }
function isPanelModule(value: unknown): value is PanelModule { return isRecord(value) && typeof value.renderReplySessions === "function"; }
function load(): PanelModule {
  const exports = loadTranspiled(path.resolve(__dirname, "../../browser-extension/terminal/reply-sessions.ts"), { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 });
  if (!isPanelModule(exports)) throw new TypeError("reply-sessions exports changed");
  return exports;
}
async function setup(t: { after(fn: () => void): void }) {
  const { Window } = await import("happy-dom"), w = new Window(), restore = replaceGlobal("document", w.document);
  t.after(() => { restore(); void w.happyDOM.close(); });
  const root = w.document.createElement("section"); w.document.body.append(root);
  const sent: object[] = [];
  return { w, root, sent, send: async (m: object) => { sent.push(m); return { status: "focused" }; } };
}
const button = (root: { querySelectorAll(s: string): Iterable<{ textContent: string | null; click(): void }> }, text: string) => [...root.querySelectorAll("button")].find(b => b.textContent === text);

test("side panel lists running replies with a return button", async t => {
  const h = await setup(t), m = load();
  m.renderReplySessions(h.root, [
    { key: "a", provider: "slack", label: "Acme", tab: "open", canReopen: true },
    { key: "b", provider: "chatwork", label: "制作チーム", tab: "open", canReopen: true },
  ], h.send);
  assert.equal(h.root.querySelectorAll(".reply-session").length, 2);
  assert.match(h.root.textContent ?? "", /実行中のLLM/);
  assert.match(h.root.textContent ?? "", /Slack · Acme/);
  assert.match(h.root.textContent ?? "", /Chatwork · 制作チーム/);
  button(h.root, "タブに戻る")?.click();
  assert.deepEqual(h.sent, [{ type: "replies:focus", key: "a" }]);
});
test("closed tab offers reopen only when a URL was saved", async t => {
  const h = await setup(t), m = load();
  m.renderReplySessions(h.root, [{ key: "a", provider: "x", label: "X", tab: "closed", canReopen: true }], h.send);
  assert.match(h.root.textContent ?? "", /元のタブは閉じられています/);
  assert.equal(button(h.root, "タブに戻る"), undefined);
  button(h.root, "会話を開き直す")?.click();
  assert.deepEqual(h.sent, [{ type: "replies:reopen", key: "a" }]);
  m.renderReplySessions(h.root, [{ key: "a", provider: "x", label: "X", tab: "closed", canReopen: false }], h.send);
  assert.match(h.root.textContent ?? "", /元のタブは閉じられています/);
  assert.equal(button(h.root, "会話を開き直す"), undefined);
});
test("a failed reopen explains itself", async t => {
  const h = await setup(t), m = load();
  m.renderReplySessions(h.root, [{ key: "a", provider: "slack", label: "Acme", tab: "closed", canReopen: true, problem: "TARGET_MISMATCH" }], h.send);
  assert.match(h.root.textContent ?? "", /開き直したタブの会話を確認できませんでした/);
});
test("empty list shows a quiet message", async t => {
  const h = await setup(t), m = load();
  m.renderReplySessions(h.root, [], h.send);
  assert.match(h.root.textContent ?? "", /実行中のLLMはありません/);
  assert.equal(h.root.querySelectorAll("button").length, 0);
});
test("a pending reopen shows that it is waiting and offers no button", async t => {
  const h = await setup(t), m = load();
  m.renderReplySessions(h.root, [{ key: "a", provider: "slack", label: "Acme", tab: "closed", canReopen: true, pending: true } as Row], h.send);
  assert.match(h.root.textContent ?? "", /会話を開いています/);
  assert.equal(h.root.querySelectorAll("button").length, 0);
});
test("an unconfirmed reply says its state is unknown", async t => {
  const h = await setup(t), m = load();
  m.renderReplySessions(h.root, [{ key: "a", provider: "slack", label: "Acme", tab: "closed", canReopen: false, unconfirmed: true } as Row], h.send);
  assert.match(h.root.textContent ?? "", /状態を確認できません/);
});
