import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import ts from "typescript";
import type { HTMLSelectElement } from "happy-dom";
import { replaceGlobal } from "./helpers/globals.cjs";
import { isRecord, loadTranspiled } from "./helpers/transpiled-module.cjs";

type Mode = "off" | "ask" | "auto";
interface PermissionSelectModule {
  syncPermissionSelect(select: HTMLSelectElement, mode: Mode | "inherit", inherited: Mode): void;
}
function isPermissionSelectModule(value: unknown): value is PermissionSelectModule {
  return isRecord(value) && typeof value.syncPermissionSelect === "function";
}
function load(): PermissionSelectModule {
  const file = path.resolve(__dirname, "../../browser-extension/terminal/permission-select.ts");
  const exports = loadTranspiled(file, { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 });
  if (!isPermissionSelectModule(exports)) throw new TypeError("permission-select exports changed");
  return exports;
}
test("permission polling leaves focused native picker and unchanged options untouched", async t => {
  const { Window } = await import("happy-dom"), w = new Window(), restore = replaceGlobal("document", w.document);
  t.after(() => {
    restore();
    w.happyDOM.abort();
  });
  const select = w.document.createElement("select");
  select.innerHTML = '<option value="inherit">既定 (Auto)</option><option value="off">Off</option><option value="ask">Ask</option><option value="auto">Auto</option>';
  w.document.body.append(select);
  select.value = "off";
  select.focus();
  const option = select.options[0], originalText = option?.firstChild;
  assert.ok(option);
  const { syncPermissionSelect } = load();
  syncPermissionSelect(select, "auto", "ask");
  assert.equal(select.value, "off");
  assert.ok(option.firstChild === originalText, "poll must not rebuild options while native menu is open");
  select.blur();
  syncPermissionSelect(select, "auto", "ask");
  assert.equal(option.textContent, "既定 (Ask)");
  assert.equal(select.value, "auto");
  const settledText = option.firstChild;
  syncPermissionSelect(select, "auto", "ask");
  assert.ok(option.firstChild === settledText, "identical background state must not mutate native options");
});
