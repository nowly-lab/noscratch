import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as path from "node:path";
import ts from "typescript";
import { isRecord, loadTranspiled } from "./helpers/transpiled-module.cjs";

type ResultMessage = (ok: boolean, code: string | null, provider: string | undefined, knowledge?: boolean) => string;
function load(): { sendResultMessage: ResultMessage; SEND_OK: string; OUTCOME_UNKNOWN_COPY: string } {
  const mod = loadTranspiled(path.resolve(__dirname, "../terminal/SendBar.tsx"), { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 });
  if (!isRecord(mod) || typeof mod.sendResultMessage !== "function" || typeof mod.SEND_OK !== "string" || typeof mod.OUTCOME_UNKNOWN_COPY !== "string") throw new TypeError("SendBar.tsx exports changed");
  return { sendResultMessage: mod.sendResultMessage as ResultMessage, SEND_OK: mod.SEND_OK, OUTCOME_UNKNOWN_COPY: mod.OUTCOME_UNKNOWN_COPY };
}

test("a Gmail send says it was sent and that Gmail's undo still applies", () => {
  const { sendResultMessage, SEND_OK, OUTCOME_UNKNOWN_COPY } = load();
  assert.equal(sendResultMessage(true, null, "gmail"), "送信しました。Gmail の「元に戻す」が出ている間は Gmail で取り消せます。");
  assert.equal(sendResultMessage(true, null, "slack"), SEND_OK);
  assert.equal(sendResultMessage(true, null, "chatwork"), SEND_OK);
  assert.equal(sendResultMessage(false, "OUTCOME_UNKNOWN", "gmail"), OUTCOME_UNKNOWN_COPY);
});

test("a knowledge save says saved, already saved, or not saved", () => {
  const { sendResultMessage } = load();
  assert.equal(sendResultMessage(true, null, "slack", true), "ナレッジに保存しました");
  assert.equal(sendResultMessage(true, "KNOWLEDGE_EXISTS", "slack", true), "保存済みのナレッジです");
  assert.equal(sendResultMessage(false, "KNOWLEDGE_FULL", "slack", true), "ナレッジを保存できませんでした（KNOWLEDGE_FULL）");
});
