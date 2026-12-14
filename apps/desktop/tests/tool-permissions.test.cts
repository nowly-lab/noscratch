import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vm from "node:vm";
import { webcrypto } from "node:crypto";
import ts from "typescript";
import { z } from "zod";
import { isRecord } from "./helpers/transpiled-module.cjs";

// Local mirror of apps/browser-extension/terminal/permissions.ts; that browser source is not part of
// this Node program, so its transpiled exports are shape-checked before use.
type Mode = "off" | "ask" | "auto";
type SettingsValue = { providers: Partial<Record<string, Mode>>; tools: Partial<Record<string, Mode>> };
type SavedValue = { providers?: Partial<Record<string, string>>; tools?: Partial<Record<string, string>> };
type Sender = { id?: string; url?: string; tab?: { id?: number } };
type Target = { url: string; documentId: string };
type PermissionState = {
  settings: SettingsValue;
  pending: { id: string; tool: string; provider: string; tabId: number; arguments: Record<string, unknown>; targetUrl?: string; expiresAt: number }[];
};
type Dependencies = { extensionId: string; popupUrl: string; read: () => Promise<object>; write: (settings: SettingsValue) => Promise<void>; now: () => number; changed: (pending: number) => void };
interface PermissionsApi {
  cancel(id?: string): void;
  status(): Promise<PermissionState>;
  run(raw: object, work: (check: () => void, target?: Target) => Promise<unknown>, prepare?: () => Promise<Target>): Promise<unknown>;
  handle(raw: object, sender: Sender): Promise<PermissionState | undefined>;
}
// The module is claimed only as a factory; the api it returns is checked by isRawPermissions and
// the states it resolves are parsed with PermissionStateSchema before the tests read them.
interface PermissionsModule { createPermissions(deps: Dependencies): unknown }
interface RawPermissions {
  cancel(id?: string): void;
  status(): unknown;
  run(raw: object, work: (check: () => void, target?: Target) => Promise<unknown>, prepare?: () => Promise<Target>): Promise<unknown>;
  handle(raw: object, sender: Sender): unknown;
}
const ModeSchema = z.enum(["off", "ask", "auto"]);
const PermissionStateSchema = z.object({
  settings: z.object({ providers: z.record(z.string(), ModeSchema), tools: z.record(z.string(), ModeSchema) }),
  pending: z.array(z.object({ id: z.string(), tool: z.string(), provider: z.string(), tabId: z.number(), arguments: z.record(z.string(), z.unknown()), targetUrl: z.string().optional(), expiresAt: z.number() })),
});

function isPermissionsModule(value: unknown): value is PermissionsModule {
  return isRecord(value) && typeof value.createPermissions === "function";
}
function isRawPermissions(value: unknown): value is RawPermissions {
  return isRecord(value) && typeof value.cancel === "function" && typeof value.status === "function" && typeof value.run === "function" && typeof value.handle === "function";
}
function checkedPermissions(raw: RawPermissions): PermissionsApi {
  return {
    cancel: id => raw.cancel(id),
    status: async () => PermissionStateSchema.parse(await raw.status()),
    run: (request, work, prepare) => raw.run(request, work, prepare),
    handle: async (request, sender) => PermissionStateSchema.optional().parse(await raw.handle(request, sender)),
  };
}
function defined<T>(value: T | undefined): T {
  if (value === undefined) throw new TypeError("Expected a value");
  return value;
}

function harness(saved: SavedValue = {}, readWait: Promise<unknown> = Promise.resolve()) {
  const file = path.resolve(__dirname, "../../browser-extension/terminal/permissions.ts");
  const mod: { exports: unknown } = { exports: {} };
  vm.runInNewContext(
    ts.transpileModule(fs.readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
    { exports: mod.exports, require: (id: string): unknown => (id === "zod" ? require("zod") : require(id)), setTimeout, clearTimeout, structuredClone, crypto: webcrypto },
  );
  if (!isPermissionsModule(mod.exports)) throw new TypeError("permissions.ts did not export createPermissions");
  let now = 1000, value: SavedValue = saved, writes = 0, failWrite = false;
  const created = mod.exports.createPermissions({
    extensionId: "owned",
    popupUrl: "chrome-extension://owned/popup.html",
    read: async () => { await readWait; return value; },
    write: async v => { if (failWrite) throw Error("STORAGE_FAILED"); value = v; writes++; },
    now: () => now,
    changed: () => {},
  });
  if (!isRawPermissions(created)) throw new TypeError("createPermissions returned an unexpected api");
  const api = checkedPermissions(created);
  const sender = { id: "owned", url: "chrome-extension://owned/popup.html" };
  const handle = (x: object) => api.handle(x, sender);
  const input = { id: "11111111-1111-4111-8111-111111111111", provider: "slack", tool: "slack__send_message", tabId: 7, arguments: { text: "exact message" }, expiresAt: 20000 };
  return {
    api, handle, input, sender,
    now: (v: number) => (now = v),
    saved: () => value,
    writes: () => writes,
    failWrite: (v: boolean) => (failWrite = v),
    settle: () => new Promise(r => setImmediate(r)),
  };
}
test("explicit Off and untrusted sender cannot enable or approve", async () => {
  const h = harness({ providers: { slack: "off" }, tools: {} }); let calls = 0;
  await assert.rejects(h.api.run(h.input, async () => ++calls), /PERMISSION_OFF/); assert.equal(calls, 0);
  assert.equal(await h.api.handle({ type: "permissions:set", scope: "slack", mode: "auto" }, { ...h.sender, tab: { id: 7 } }), undefined);
  assert.equal(h.writes(), 0);
});
test("Auto persists, per-tool override wins, malformed scopes rejected", async () => {
  const h = harness(); await h.handle({ type: "permissions:set", scope: "slack", mode: "auto" });
  let calls = 0; await h.api.run(h.input, async check => { check(); calls++; }); assert.equal(calls, 1);
  await h.handle({ type: "permissions:set", scope: "slack__send_message", mode: "off" });
  await assert.rejects(h.api.run(h.input, async () => calls++), /PERMISSION_OFF/);
  await assert.rejects(h.handle({ type: "permissions:set", scope: "slack__arbitrary", mode: "auto" }));
  assert.equal(defined(h.saved().providers).slack, "auto");
});
test("Ask one-use approval is bound to pending exact request; reject and expiry never execute", async () => {
  const h = harness(); await h.handle({ type: "permissions:set", scope: "slack", mode: "ask" });
  let calls = 0; const promise = h.api.run(h.input, async check => { check(); return ++calls; }); await h.settle();
  const state = defined(await h.handle({ type: "permissions:status" })); assert.equal(state.pending[0].arguments.text, "exact message");
  await h.handle({ type: "permissions:decide", id: state.pending[0].id, allow: true }); assert.equal(await promise, 1);
  await assert.rejects(h.handle({ type: "permissions:decide", id: state.pending[0].id, allow: true }), /APPROVAL_NOT_FOUND/);
  const denied = h.api.run({ ...h.input, id: "22222222-2222-4222-8222-222222222222" }, async () => calls++); const rejected = assert.rejects(denied, /PERMISSION_DENIED/); await h.settle();
  const p = defined(await h.handle({ type: "permissions:status" })).pending[0]; await h.handle({ type: "permissions:decide", id: p.id, allow: false }); await rejected; assert.equal(calls, 1);
  h.now(30000); await assert.rejects(h.api.run(h.input, async () => calls++), /APPROVAL_EXPIRED/); assert.equal(calls, 1);
});
test("policy change, cancellation and final deadline check revoke earlier grants", async () => {
  const h = harness(); await h.handle({ type: "permissions:set", scope: "slack", mode: "auto" });
  let finish = (): void => {}, started = (): void => {};
  const entered = new Promise<void>(r => { started = r; });
  const result = h.api.run(h.input, async check => { started(); await new Promise<void>(r => { finish = r; }); check(); });
  const rejected = assert.rejects(result, /PERMISSION_CHANGED/); await entered;
  await h.handle({ type: "permissions:set", scope: "slack", mode: "off" }); finish(); await rejected;
  await h.handle({ type: "permissions:set", scope: "slack", mode: "ask" });
  const pending = h.api.run(h.input, async () => assert.fail("cancelled execution")); const cancelled = assert.rejects(pending, /PERMISSION_CANCELLED/); await h.settle(); h.api.cancel(h.input.id); await cancelled;
  await h.handle({ type: "permissions:set", scope: "slack", mode: "auto" });
  await assert.rejects(h.api.run({ ...h.input, id: "33333333-3333-4333-8333-333333333333" }, async check => { h.now(30000); check(); }), /APPROVAL_EXPIRED/);
});
test("missing deadline or storage failure fail closed", async () => {
  const h = harness(); await assert.rejects(h.api.run({ ...h.input, expiresAt: undefined }, async () => assert.fail()), /UPGRADE_REQUIRED/);
  const bad = harness({ providers: { slack: "broken" }, tools: {} }); await assert.rejects(bad.api.run(bad.input, async () => assert.fail()));
});
test("cancellation arriving during storage load cannot execute after approval", async () => {
  const h = harness(); await h.handle({ type: "permissions:set", scope: "slack", mode: "auto" });
  h.api.cancel(h.input.id);
  await assert.rejects(h.api.run(h.input, async () => assert.fail("cancel tombstone lost")), /PERMISSION_CANCELLED/);
});
test("Off does not inspect target, Ask fixes target before approval", async () => {
  const h = harness({ providers: { slack: "off" }, tools: {} }); let captures = 0;
  const prepare = async () => { captures++; return { url: "https://app.slack.com/client/team/channel", documentId: "original" }; };
  await assert.rejects(h.api.run(h.input, async () => assert.fail(), prepare), /PERMISSION_OFF/); assert.equal(captures, 0);
  await h.handle({ type: "permissions:set", scope: "slack", mode: "ask" });
  const call = h.api.run(h.input, async (check, target) => { check(); assert.equal(defined(target).documentId, "original"); }, prepare); await h.settle();
  const entry = defined(await h.handle({ type: "permissions:status" })).pending[0]; assert.match(defined(entry.targetUrl), /channel/); await h.handle({ type: "permissions:decide", id: entry.id, allow: true }); await call; assert.equal(captures, 1);
});

test("socket retirement during permission storage load cancels before admission", async () => {
  let release = (): void => {}; const load = new Promise<void>(r => { release = r; });
  const h = harness({ providers: { slack: "auto" }, tools: {} }, load);
  const run = h.api.run(h.input, async () => assert.fail("retired request executed"));
  const rejected = assert.rejects(run, /PERMISSION_CANCELLED/);
  h.api.cancel(); release(); await rejected;
});

test("failed restrictive setting write blocks later Auto until explicit successful save", async () => {
  const h = harness({ providers: { slack: "auto" }, tools: {} });
  h.failWrite(true); await assert.rejects(h.handle({ type: "permissions:set", scope: "slack", mode: "off" }), /STORAGE_FAILED/);
  await assert.rejects(h.api.run(h.input, async () => assert.fail()), /PERMISSION_STORAGE_UNAVAILABLE/);
  h.failWrite(false); await h.handle({ type: "permissions:set", scope: "slack", mode: "off" });
  await assert.rejects(h.api.run(h.input, async () => assert.fail()), /PERMISSION_OFF/);
});

test("all fifteen tools default Auto without writing or confirming", async () => {
  const h = harness();
  for (const tool of ["slack__inspect_context", "slack__read_thread", "slack__send_message", "chatwork__inspect_context", "chatwork__read_messages", "chatwork__send_message", "gmail__inspect_context", "gmail__read_messages", "gmail__send_message", "x__inspect_context", "x__read_posts", "x__open_composer", "teams__inspect_context", "teams__read_messages", "teams__send_message"]) assert.equal(await h.api.run({ ...h.input, provider: tool.split("__")[0], tool }, async () => 42), 42);
  assert.equal(h.writes(), 0); assert.equal((await h.api.status()).pending.length, 0);
});
test("trusted all-Auto action clears saved overrides atomically", async () => {
  const h = harness({ providers: { slack: "off", chatwork: "ask" }, tools: { slack__send_message: "off" } });
  assert.equal(await h.api.handle({ type: "permissions:all-auto" }, { ...h.sender, tab: { id: 7 } }), undefined);
  await h.handle({ type: "permissions:all-auto" }); assert.equal(h.writes(), 1);
  assert.equal(await h.api.run(h.input, async () => 42), 42); assert.equal(Object.keys(defined(h.saved().tools)).length, 0);
  h.failWrite(true); await assert.rejects(h.handle({ type: "permissions:all-auto" }), /STORAGE_FAILED/);
  await assert.rejects(h.api.run(h.input, async () => 42), /PERMISSION_STORAGE_UNAVAILABLE/);
});
test("Ask shows the files of a file send by name and size, never their contents", async () => {
  const h = harness(); await h.handle({ type: "permissions:set", scope: "slack", mode: "ask" });
  const files = [{ name: "報告.pdf", size: 4, sha256: "0".repeat(64), data: "cGRmIQ==" }];
  const promise = h.api.run({ ...h.input, tool: "slack__send_files", arguments: { text: "本文", files } }, async () => "sent"); await h.settle();
  const state = defined(await h.handle({ type: "permissions:status" }));
  // The permissions module runs in its own VM context: compare the plain data.
  assert.deepEqual(JSON.parse(JSON.stringify(state.pending[0].arguments)), { text: "本文", files: [{ name: "報告.pdf", size: 4 }] });
  assert.doesNotMatch(JSON.stringify(state), /cGRmIQ==/);
  await h.handle({ type: "permissions:decide", id: state.pending[0].id, allow: true }); assert.equal(await promise, "sent");
});
