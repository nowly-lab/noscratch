import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vm from "node:vm";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { z } from "zod";
import { spawnCodexProcess } from "@slack-terminal/runtime/codex-process";
import { createSessionManager } from "@slack-terminal/runtime/sessions";
import type { Pty, PtyExit, PtyOptions, SpawnPty } from "@slack-terminal/runtime/types";

type Launch = { file: string; args: string[]; opts: PtyOptions };
type Response = Awaited<ReturnType<ReturnType<typeof createSessionManager>["request"]>>;
type Resource = "socket" | "pty" | "backend";

function defined<T>(value: T | undefined): T {
  if (value === undefined) throw new TypeError("Expected a value");
  return value;
}
function sessionOf(response: Response): { id: string; generation: string } {
  if (!response.ok || response.value === null || !("generation" in response.value)) throw new TypeError("Expected a session response");
  return response.value;
}
const failureCode = (response: Response): string | undefined => (response.ok ? undefined : response.code);
const Receipt = z.array(z.string());

// Loads the emitted runtime module with selected dependencies replaced, as a module-level
// composite of the production code (the replacement of Module#require in the original test).
function loadWithRequire(filename: string, override: (id: string) => unknown): unknown {
  const nodeRequire = createRequire(filename);
  const record: { exports: unknown } = { exports: {} };
  const body = vm.compileFunction(fs.readFileSync(filename, "utf8"), ["exports", "require", "module", "__filename", "__dirname"], { filename });
  Reflect.apply(body, undefined, [record.exports, (id: string): unknown => override(id) ?? nodeRequire(id), record, filename, path.dirname(filename)]);
  return record.exports;
}
// The composite module is claimed only as a factory; the process it returns is checked as a Pty.
interface CompositeCodexModule {
  spawnCodexProcess(prompt: string, options: PtyOptions, spawnPty: SpawnPty): unknown;
}
function isCodexModule(value: unknown): value is CompositeCodexModule {
  return typeof value === "object" && value !== null && "spawnCodexProcess" in value && typeof value.spawnCodexProcess === "function";
}
function optionalFunction(value: object, name: string): boolean {
  const member: unknown = Reflect.get(value, name);
  return member === undefined || typeof member === "function";
}
function optionalBoolean(value: object, name: string): boolean {
  const member: unknown = Reflect.get(value, name);
  return member === undefined || typeof member === "boolean";
}
function isPty(value: unknown): value is Pty {
  if (typeof value !== "object" || value === null) return false;
  const closed: unknown = Reflect.get(value, "closed");
  return ["write", "resize", "kill", "onData", "onExit"].every(name => typeof Reflect.get(value, name) === "function") &&
    ["onActivity", "pause", "resume", "enqueue"].every(name => optionalFunction(value, name)) &&
    ["ready", "failed"].every(name => optionalBoolean(value, name)) &&
    (closed === undefined || (typeof closed === "object" && closed !== null && "then" in closed && typeof closed.then === "function"));
}

test("native TUI reports initial and queued activity without touching typed input", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slack-tui-test-"));
  // The fake CLI is checked TypeScript (fixtures/fake-codex.cts); the launcher only names it.
  fs.writeFileSync(path.join(dir, "fake-codex.json"), JSON.stringify({ dir }));
  fs.writeFileSync(path.join(dir, "codex"), `#!${process.execPath}\nrequire(${JSON.stringify(path.join(__dirname, "fixtures/fake-codex.cjs"))});\n`, { mode: 0o700 });
  let launch: Launch | undefined;
  const writes: string[] = [];
  const p = spawnCodexProcess("initial context", { name: "xterm-256color", cwd: dir, env: { ...stringEnv(), PATH: dir + ":" + process.env.PATH }, cols: 80, rows: 24, mcp: { endpoint: "http://127.0.0.1:9/mcp", token: "a".repeat(64) } }, (file, args, opts) => {
    launch = { file, args, opts };
    return { write: d => writes.push(d), resize() {}, kill() {}, onData() {}, onExit() {} };
  });
  t.after(() => { p.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  const activity: string[] = []; const subscription = p.onActivity(event => activity.push(event.type));
  assert.deepEqual(activity, ["turn-start"]);
  await p.enqueue("fast-failure"); assert.equal(p.failed, true);
  assert.ok(activity.includes("turn-end"));
  assert.equal(activity.filter(v => v === "turn-start").length, 2);
  await p.enqueue("next context");
  const launched = defined(launch);
  assert.equal(launched.file, "codex"); assert.equal(launched.args.at(-1), "initial context"); assert.ok(launched.args.includes("danger-full-access")); assert.ok(!launched.args.includes("exec")); assert.ok(launched.args.includes("--no-alt-screen")); assert.equal(launched.args[launched.args.indexOf("--ask-for-approval") + 1], "never");
  p.write("unfinished instruction"); await p.enqueue("another target"); assert.deepEqual(writes, ["unfinished instruction"]);
  await assert.rejects(p.enqueue("fail")); assert.equal(p.failed, true);
  await p.enqueue("retry"); assert.equal(p.failed, false);

  const receipts = fs.readFileSync(path.join(dir, "queue.jsonl"), "utf8").trim().split("\n").map(line => Receipt.parse(JSON.parse(line)));
  const before = activity.length;
  const failed = p.enqueue("fail-after-turn"); const queued = p.enqueue("concurrent-hold");
  await assert.rejects(failed); await queued;
  const recent = activity.slice(before); assert.equal(recent.filter(v => v === "turn-start").length - recent.filter(v => v === "turn-end").length, 1);
  subscription.dispose(); const observed = activity.length; await p.enqueue("after-dispose"); assert.equal(activity.length, observed);
  assert.equal(receipts[0].at(-1), "next context"); assert.ok(receipts.every(a => a.includes("11111111-1111-1111-1111-111111111111")));
});

// PtyOptions.env is string-valued; process.env entries that are undefined are dropped.
function stringEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  return env;
}

for (const failing of ["socket", "pty", "backend", "backend-error", "all"]) test(`production composite retries only unfinished ${failing} resources through manager stop/reap/shutdown`, async t => {
  const calls: Resource[] = [], attempts: Record<Resource, number> = { socket: 0, pty: 0, backend: 0 }, diagnostics: { code: string }[] = [];
  let socket: Socket | undefined, innerExit: ((event: PtyExit) => void) | undefined, directory: string | undefined, handle: Pty | undefined, launched = (): void => {};
  const ready = new Promise<void>(resolve => { launched = resolve; });
  const cleanup = (resource: Resource) => {
    calls.push(resource); attempts[resource]++;
    if ((failing === resource || failing === "all" || failing === "backend-error" && resource === "backend") && attempts[resource] === 1) {
      if (failing === "backend-error") backend.emit("error", Error("backend signal error"));
      throw Error(resource + " cleanup failed");
    }
  };
  class Backend extends EventEmitter {
    pid = 12345;
    kill(): boolean { cleanup("backend"); this.emit("exit", 0); return true; }
  }
  const backend = new Backend();
  const Request = z.object({ id: z.number().optional() });
  class Socket extends EventEmitter {
    constructor() { super(); socket = this; queueMicrotask(() => this.emit("open")); }
    send(raw: string) { const request = Request.parse(JSON.parse(raw)); if (request.id) queueMicrotask(() => this.emit("message", Buffer.from(JSON.stringify({ id: request.id, result: {} })))); }
    close() { cleanup("socket"); this.emit("close"); }
  }
  const filename = require.resolve("@slack-terminal/runtime/codex-process");
  const composite = loadWithRequire(filename, id => {
    if (id === "./codex-config.cjs") return { createCodexMcpConfig: () => ({ args: [], env: process.env }), assertCodexMcpIsolation() {} };
    if (id === "node:child_process") return { spawn: () => backend, execFile() { throw Error("unexpected queue"); } };
    if (id === "ws") return Socket;
    if (id === "node:fs") return { ...fs, mkdtempSync(prefix: string) { directory = fs.mkdtempSync(prefix); return directory; }, existsSync(file: string) { return file === path.join(defined(directory), "s") || fs.existsSync(file); } };
    return undefined;
  });
  if (!isCodexModule(composite)) throw new TypeError("codex-process did not export spawnCodexProcess");
  const manager = createSessionManager({
    cwd: process.cwd(), shell: "/bin/zsh", maxSessions: 1, onDiagnostic: diagnostic => diagnostics.push(diagnostic), spawn() { throw Error("unexpected shell"); }, spawnReply: (prompt, options) => {
      const created = composite.spawnCodexProcess(prompt, options, (): Pty => { launched(); return { write() {}, resize() {}, onData() {}, onExit(fn) { innerExit = fn; }, kill() { cleanup("pty"); innerExit?.({ exitCode: 0 }); } }; });
      if (!isPty(created)) throw new TypeError("spawnCodexProcess returned an unexpected process");
      handle = created; return created;
    },
  });
  t.after(async () => { await manager.shutdown(); if (directory) fs.rmSync(directory, { recursive: true, force: true }); });
  const command = (op: string, fields: Record<string, unknown> = {}) => manager.request("client", { op, appId: manager.appId, ...fields });
  const created = await command("create", { requestId: "create", cwd: process.cwd(), title: "Composite", codexPrompt: "reply" }); assert.equal(created.ok, true);
  await ready; await new Promise(resolve => setImmediate(resolve));
  const reply = defined(handle);
  let exits = 0, throwingExits = 0, lateExits = 0;
  reply.onExit(() => { throwingExits++; throw Error("observer failed"); }); reply.onExit(() => exits++);
  assert.equal((await command("stop", { requestId: "stop", sessionId: sessionOf(created).id, generation: sessionOf(created).generation })).ok, true);
  assert.deepEqual(calls, ["socket", "pty", "backend"], "every resource must be attempted despite another resource throwing");
  assert.equal(exits, 1); assert.equal(throwingExits, 1); assert.equal(manager.list().length, 0);
  assert.ok(diagnostics.some(d => d.code === "TEARDOWN_FAILED"));
  assert.ok(manager.diagnostics().some(d => d.code === "TEARDOWN_FAILED" && d.pending));
  assert.equal(failureCode(await command("create", { requestId: "blocked", cwd: process.cwd(), title: "Blocked" })), "LIMIT");
  assert.deepEqual(await manager.reapIdle(), []);
  const retried: Resource[] = failing === "all" ? ["socket", "pty", "backend"] : [failing === "backend-error" ? "backend" : resourceOf(failing)]; assert.deepEqual(calls, ["socket", "pty", "backend", ...retried]);
  assert.ok(manager.diagnostics().every(d => !("pending" in d && d.pending)));
  reply.onExit(() => lateExits++); reply.kill(); defined(innerExit)({ exitCode: 0 }); defined(socket).emit("close"); backend.emit("exit", 0); await manager.shutdown();
  assert.deepEqual(calls, ["socket", "pty", "backend", ...retried]); assert.equal(exits, 1); assert.equal(throwingExits, 1); assert.equal(lateExits, 1);
});

function resourceOf(value: string): Resource {
  if (value === "socket" || value === "pty" || value === "backend") return value;
  throw new TypeError(`Not a resource: ${value}`);
}
