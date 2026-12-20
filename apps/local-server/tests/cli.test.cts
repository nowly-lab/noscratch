import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { runCli, type CliDependencies } from "../src/cli.cjs";
import { createKnowledgeStore, knowledgeDirectory, KNOWLEDGE_MESSAGES } from "@slack-terminal/runtime/knowledge";
import { serve, createReplyLauncher, type Service } from "../src/main.cjs";
import type { PtyOptions } from "@slack-terminal/runtime/types";
import { fakePty } from "./fixtures/fake-pty.cjs";
import { randomUUID } from "node:crypto";
import { defaultPreferences } from "@slack-terminal/runtime/reply-preferences";
const fixtureScript = (name: string) => path.resolve(__dirname, "fixtures", name);
// CLI output is untrusted JSON; tests read fields structurally.
function parse(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw Error("Expected a JSON object: " + text);
  return Object.fromEntries(Object.entries(value));
}
const record = (value: unknown): Record<string, unknown> => {
  if (typeof value !== "object" || value === null) throw Error("Expected an object");
  return Object.fromEntries(Object.entries(value));
};
function fixture(t: TestContext) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "local-cli-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  return profile;
}
type CommandResult = { code: number; output: Record<string, unknown> | null; error: Record<string, unknown> | null };
async function command(profile: string, args: string[], dependencies: CliDependencies = {}): Promise<CommandResult> {
  let output = "",
    error = "";
  const code = await runCli([...args, "--profile", profile], {
    ...dependencies,
    stdout: {
      write: (value) => {
        output += value;
      },
    },
    stderr: {
      write: (value) => {
        error += value;
      },
    },
  });
  return {
    code,
    output: output ? parse(output) : null,
    error: error ? parse(error) : null,
  };
}
const out = (result: CommandResult) => record(result.output);
const err = (result: CommandResult) => record(result.error);
test("CLI start, status, workspace and stop use the shared real service with JSON exit codes", async (t) => {
  const profile = fixture(t);
  let service: Service | undefined;
  t.after(async () => service?.stop());
  const fake = fakePty;
  const launchAgent = {
    async remove() {},
    async start() {
      service = await serve({
        profile,
        staticRoot: profile,
        defaultCwd: profile,
        spawnPty: fake,
      });
    },
  };
  assert.deepEqual(await command(profile, ["status"]), {
    code: 1,
    output: { running: false },
    error: null,
  });
  const start = await command(profile, ["start"], { launchAgent });
  assert.equal(start.code, 0);
  assert.equal(out(start).protocolVersion, 2);
  assert.deepEqual(out(start).capabilities, ["terminal","service-update-admission"]);
  assert.equal(out(start).mcpEndpoint, null);
  assert.equal(
    out(await command(profile, ["status"])).instanceId,
    out(start).instanceId,
  );
  const workspace = await command(profile, [
    "workspace",
    "set",
    "T0EXAMPLE1",
    profile,
  ]);
  assert.equal(workspace.code, 0);
  assert.equal(
    record(record(parse(fs.readFileSync(path.join(profile, "workspace-folders.json"), "utf8"))
      .folders).T0EXAMPLE1).path,
    fs.realpathSync(profile),
  );
  assert.equal(out(await command(profile, ["stop"])).stopped, true);
  assert.equal((await command(profile, ["status"])).code, 1);
  assert.equal(
    err(await command(profile, ["workspace", "set", "T000001", "relative"]))
      .code,
    "INVALID_ARGUMENT",
  );
  assert.equal((await command(profile, ["nonsense"])).code, 1);
  assert.equal(
    err(await command(profile, ["status", "--startup-generation", "unexpected"]))
      .code,
    "INVALID_ARGUMENT",
  );
  assert.equal(
    err(await command(profile, ["serve", "--startup-generation", "../unsafe"]))
      .code,
    "INVALID_ARGUMENT",
  );
});
test("foreground CLI reports a nonzero JSON error when shutdown cannot release its running lock", async (t) => {
  const profile = fixture(t);
  const result = await command(profile, ["serve"], {
    signals: false,
    timeoutMs: 15,
    spawnPty: fakePty,
    serve: async (options) => {
      const service = await serve(options);
      fs.mkdirSync(path.join(profile, "service-running.lock/reclaim"), {
        mode: 0o700,
      });
      queueMicrotask(() => {
        void service.stop().catch(() => {});
      });
      return service;
    },
  });
  assert.equal(result.code, 1);
  assert.equal(out(result).event, "ready");
  assert.equal(err(result).code, "PROFILE_LOCKED");
  assert.equal(
    fs.existsSync(path.join(profile, "service-running.lock/reclaim")),
    true,
  );
});
test("foreground CLI with fake children can be authenticated and stopped by another Node process", async (t) => {
  const profile = fixture(t),
    cli = path.resolve(__dirname, "../src/cli.cjs");
  const child = spawn(process.execPath, [fixtureScript("serve-child.cjs"), profile], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGTERM");
  });
  let diagnostics = "";
  child.stderr.on("data", (chunk: Buffer) => {
    diagnostics += chunk;
  });
  const ready = await new Promise<Record<string, unknown>>((resolve, reject) => {
    let output = "";
    const timer = setTimeout(
      () => reject(Error("No readiness: " + diagnostics)),
      3000,
    );
    child.once("error", reject);
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk;
      const line = output.split("\n")[0] ?? "";
      if (output.includes("\n")) {
        clearTimeout(timer);
        resolve(parse(line));
      }
    });
  });
  assert.equal(ready.event, "ready");
  const status = parse(
    execFileSync(process.execPath, [cli, "status", "--profile", profile], {
      encoding: "utf8",
    }),
  );
  assert.equal(status.instanceId, ready.instanceId);
  const exited = new Promise((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal })),
  );
  assert.deepEqual(
    parse(
      execFileSync(process.execPath, [cli, "stop", "--profile", profile], {
        encoding: "utf8",
      }),
    ),
    { stopped: true },
  );
  assert.deepEqual(await exited, { code: 0, signal: null });
  assert.equal(diagnostics, "");
});
test("server/CLI import never loads Electron, writes settings or starts a process", () => {
  const main = path.resolve(__dirname, "../src/main.cjs"),
    cli = path.resolve(__dirname, "../src/cli.cjs");
  assert.doesNotThrow(() => execFileSync(process.execPath, [fixtureScript("import-guard.cjs"), main, cli]));
});
test("two independent Node start clients converge to one authenticated service", async (t) => {
  const profile = fixture(t),
    marker = path.join(profile, "spawns");
  const children = [
    spawn(process.execPath, [fixtureScript("start-child.cjs"), profile, marker]),
    spawn(process.execPath, [fixtureScript("start-child.cjs"), profile, marker]),
  ];
  t.after(async () => {
    await command(profile, ["stop"]);
    for (const child of children)
      if (child.exitCode === null) child.kill("SIGTERM");
  });
  const outputs = await Promise.all(
    children.map(
      (child) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          let output = "",
            error = "";
          const timer = setTimeout(
            () => reject(Error("No start result: " + error)),
            3000,
          );
          child.stderr.on("data", (chunk: Buffer) => {
            error += chunk;
          });
          child.once("error", reject);
          child.stdout.on("data", (chunk: Buffer) => {
            output += chunk;
            if (output.includes("\n")) {
              clearTimeout(timer);
              resolve(parse(output.split("\n")[0] ?? ""));
            }
          });
        }),
    ),
  );
  assert.equal(outputs[0]?.instanceId, outputs[1]?.instanceId);
  assert.equal(fs.readFileSync(marker, "utf8"), "spawn\n");
  assert.equal((await command(profile, ["stop"])).code, 0);
});
test("doctor checks an explicit fake Codex executable and reports missing features honestly", async (t) => {
  const profile = fixture(t),
    codex = path.join(profile, "codex");
  fs.writeFileSync(
    codex,
    `#!/bin/sh\ncase "$*" in\n'--version') echo 'codex fixture';;\n'--help') echo 'remote mcp app-server';;\n'app-server --help') echo 'app-server';;\n'login status') exit 0;;\n*) exit 1;;\nesac\n`,
    { mode: 0o700 },
  );
  const result = await command(profile, ["doctor"], { codexPath: codex });
  assert.equal(result.code, 1);
  assert.equal(out(result).code, "CODEX_MCP_ISOLATION_UNSUPPORTED");
  assert.equal(out(result).authenticated, true);
  assert.deepEqual(out(result).capabilities, {
    remote: true,
    appServer: true,
    queue: false,
    mcp: true,
    mcpIsolation: false,
  });
  const missing = await command(profile, ["doctor"], {
    codexPath: path.join(profile, "absent"),
  });
  assert.equal(missing.code, 1);
  assert.equal(out(missing).code, "CODEX_UNAVAILABLE");
});

test("doctor checks queue flags on the exact executable without enqueuing", async (t) => {
  const profile = fixture(t), codex = path.join(profile, "verified-tool");
  for (const supported of [true, false]) {
    fs.writeFileSync(codex, `#!/bin/sh
case "$*" in
'--version') echo 'codex fixture';;
'--help') echo 'remote mcp app-server';;
'app-server --help') echo 'app-server';;
'queue --help') echo 'queue --remote --thread ${supported ? "--message" : ""}';;
'login status') exit 0;;
*) exit 1;;
esac
`, { mode: 0o700 });
    const result = await command(profile, ["doctor"], { codexPath: codex });
    assert.equal(out(result).codexPath, codex);
    assert.equal(record(out(result).capabilities).queue, supported);
    assert.equal(result.code, 1); // The stub intentionally lacks effective MCP config.
  }
});

test('production reply launcher dispatches Claude and Codex without fallback',t=>{
 const dir=fixture(t),claude=path.join(dir,'claude'),codex=path.join(dir,'codex');for(const f of [claude,codex])fs.writeFileSync(f,'#!/bin/sh\nexit 0\n',{mode:0o700});
 const calls: { kind: string; prompt: string; options: PtyOptions }[]=[];
 const launcher=createReplyLauncher({profile:dir,codexPath:codex,claudePath:claude},fakePty, {claude:(prompt,options)=>{calls.push({kind:'claude',prompt,options});return fakePty();},codex:(prompt,options)=>{calls.push({kind:'codex',prompt,options});return fakePty();}});
 const ptyOptions={name:'xterm',cols:80,rows:24,cwd:dir,env:{}};
 launcher('a',{...ptyOptions,llm:'claude',mcp:{endpoint:'http://127.0.0.1:9/mcp',token:'fixture'}});launcher('b',{...ptyOptions,llm:'codex',mcp:{endpoint:'http://127.0.0.1:9/mcp',token:'fixture'}});assert.deepEqual(calls.map(c=>c.kind),['claude','codex']);assert.equal(calls[0]?.options.claudePath,claude);assert.equal(calls[1]?.options.codexPath,codex);
});
test("mcp serves the Claude Code MCP over stdio and, with no service, answers that the app must be started", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "slack-cli-mcp-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  fs.chmodSync(profile, 0o700);
  const child = spawn(process.execPath, [path.resolve(__dirname, "../src/cli.cjs"), "mcp", "--profile", profile], { stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => child.kill());
  const replies = new Map<number, Record<string, unknown>>();
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      const message = parse(line);
      if (typeof message.id === "number") replies.set(message.id, message);
    }
  });
  const send = (message: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  const reply = async (id: number) => {
    for (let i = 0; i < 200 && !replies.has(id); i++) await new Promise((r) => setTimeout(r, 25));
    const found = replies.get(id);
    if (!found) throw Error("No MCP reply " + id);
    return found;
  };
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } });
  await reply(1);
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/list" });
  const tools = record(record((await reply(2)).result).tools);
  assert.ok(Object.values(tools).some((x) => record(x).name === "noscratch_send"));
  send({ id: 3, method: "tools/call", params: { name: "noscratch_list", arguments: {} } });
  const result = record((await reply(3)).result);
  assert.equal(result.isError, true);
  const content = Object.values(record(result.content)).map(record)[0];
  assert.equal(parse(String(content?.text)).code, "NOT_RUNNING");
  assert.equal(fs.existsSync(path.join(profile, "service.json")), false, "the MCP never starts the service");
});
test("mcp exits when Claude Code closes stdin, even after a tool call", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "slack-cli-mcp-eof-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  fs.chmodSync(profile, 0o700);
  const child = spawn(process.execPath, [path.resolve(__dirname, "../src/cli.cjs"), "mcp", "--profile", profile], { stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => child.kill());
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } }) + "\n");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "noscratch_list", arguments: {} } }) + "\n");
  await new Promise((r) => setTimeout(r, 300));
  child.stdin.end();
  const code = await Promise.race([exited, new Promise<string>((r) => setTimeout(() => r("timeout"), 5000))]);
  assert.equal(code, 0);
});
test("saved replies resume only after the service is published, so slow LLM launches never fail its startup", async (t) => {
  const profile = fixture(t);
  const roles = defaultPreferences().roles.filter(role => role.selected);
  const saved = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"].map(sessionId => ({
    sessionId, title: "Claude Code · Acme", cwd: profile, llm: "claude", roles, conversationId: randomUUID(), tabId: 7, principal: "device",
    target: { provider: "slack", connectionId: "trusted-profile", workspaceId: "T123456", accountId: "U123456", conversationId: "C123456", threadId: "1.1", messageId: "1.1" },
    meta: { provider: "slack", workspaceName: "Acme", conversationLabel: "Acme", startedAt: 1 }, pending: null,
  }));
  fs.writeFileSync(path.join(profile, "reply-sessions.json"), JSON.stringify({ version: 1, replies: saved }), { mode: 0o600 });
  const resumed: string[] = [];
  const service = await serve({
    profile, staticRoot: profile, defaultCwd: profile, spawnPty: fakePty,
    providerFactory: () => ({ start: async () => {}, stop: async () => {}, connect: async () => { throw Error("offline"); }, status: () => ({ state: "starting", generation: null }), subscribeStatus: () => () => {} }),
    // Each launch blocks the event loop longer than the 1 s identity check allows.
    spawnReply: (_prompt: string, options: PtyOptions) => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200);
      resumed.push(String(options.conversation?.id));
      let exit: ((event: { exitCode: number }) => void) | undefined;
      return { write() {}, resize() {}, onData() {}, onExit(fn) { exit = fn; }, kill() { exit?.({ exitCode: 0 }); }, conversationId: options.conversation?.id };
    },
  });
  t.after(() => service.stop());
  assert.equal(await service.runtime.resumeSaved(), 2);
  assert.deepEqual(resumed, saved.map(reply => reply.conversationId));
  assert.deepEqual(service.runtime.manager.list().map(s => s.id).sort(), saved.map(reply => reply.sessionId));
});

// Every knowledge test reads its own mkdtemp working folder (fixture), passed with --folder; the
// profile is a separate mkdtemp folder, passed with --profile, and never holds knowledge.
const entriesOf = (result: CommandResult) => {
  const list = out(result).entries;
  if (!Array.isArray(list)) throw Error("entries must be a list");
  return list.map(record);
};
test("knowledge list and show read the saved knowledge offline, unscoped entries included, newest first", async (t) => {
  const profile = fixture(t), folder = fs.realpathSync(fixture(t));
  const empty = await command(profile, ["knowledge", "list", "--folder", folder]);
  assert.equal(empty.code, 0);
  assert.deepEqual(entriesOf(empty), []);
  let clock = 1_800_000_000_000;
  const store = createKnowledgeStore({ folder, now: () => (clock += 1000) });
  const scoped = (await store.save({ provider: "slack", workspaceId: "T000001", text: "リリース手順\n1. タグを打つ", sourceUrl: "https://app.slack.com/client/T000001/C000001", sourceTitle: "general" })).entry;
  const unscoped = (await store.save({ provider: "gmail", workspaceId: null, text: "署名なしのメモ", sourceUrl: "https://mail.google.com/mail/u/0/", sourceTitle: "受信トレイ" })).entry;

  const listed = await command(profile, ["knowledge", "list", "--folder", folder]);
  assert.equal(listed.code, 0);
  assert.equal(listed.error, null);
  const entries = entriesOf(listed);
  assert.deepEqual(entries.map((e) => e.id), [unscoped.id, scoped.id]);
  assert.deepEqual(entries.map((e) => e.workspaceId), [null, "T000001"]);
  assert.equal(entries[1]?.savedAt, new Date(scoped.savedAt).toISOString());
  assert.equal(entries[1]?.file, scoped.file);
  assert.equal(entries[1]?.text, undefined, "list carries no text");
  assert.equal(out(listed).directory, knowledgeDirectory(folder));
  assert.equal(fs.existsSync(knowledgeDirectory(profile)), false, "the profile holds no knowledge");

  const queried = await command(profile, ["knowledge", "list", "--query", "リリース", "--folder", folder]);
  // "--folder" as the query text is a query, not the option.
  assert.equal((await command(profile, ["knowledge", "list", "--query", "--folder", "--folder", folder])).code, 0);
  assert.deepEqual(entriesOf(queried).map((e) => e.id), [scoped.id]);

  for (const [entry, text] of [[scoped, "リリース手順\n1. タグを打つ"], [unscoped, "署名なしのメモ"]] as const) {
    const shown = await command(profile, ["knowledge", "show", entry.id, "--folder", folder]);
    assert.equal(shown.code, 0);
    const value = record(out(shown).entry);
    assert.deepEqual([value.id, value.text, value.workspaceId, value.savedAt], [entry.id, text, entry.workspaceId, new Date(entry.savedAt).toISOString()]);
  }

  // A --folder given through a link (a moved profile, ~/work linked elsewhere) reads the real folder.
  const link = path.join(fixture(t), "link");
  fs.symlinkSync(folder, link);
  assert.deepEqual(entriesOf(await command(profile, ["knowledge", "list", "--folder", link])).map((e) => e.id), [unscoped.id, scoped.id]);

  // Without --folder, the folder the command runs in.
  const before = process.cwd();
  process.chdir(folder);
  t.after(() => process.chdir(before));
  assert.deepEqual(entriesOf(await command(profile, ["knowledge", "list"])).map((e) => e.id), [unscoped.id, scoped.id]);
});

test("knowledge commands reject bad arguments and report failures with fixed messages only", async (t) => {
  const profile = fixture(t), folder = fs.realpathSync(fixture(t));
  for (const args of [["knowledge"], ["knowledge", "show"], ["knowledge", "show", "a", "b"], ["knowledge", "list", "--query"], ["knowledge", "list", "extra"], ["knowledge", "list", "--folder"], ["knowledge", "list", "--folder", "relative/dir"]]) {
    const result = await command(profile, args);
    assert.equal(result.code, 1, args.join(" "));
    assert.equal(err(result).code, "INVALID_ARGUMENT", args.join(" "));
    assert.equal(result.output, null);
  }
  const missing = await command(profile, ["knowledge", "show", "00000000-0000-4000-8000-000000000000", "--folder", folder]);
  assert.equal(missing.code, 1);
  assert.deepEqual(err(missing), { code: "KNOWLEDGE_NOT_FOUND", message: KNOWLEDGE_MESSAGES.KNOWLEDGE_NOT_FOUND });
  // A deliberately corrupt index inside this test's own temporary folder: a fixed code and
  // message, never the folder path or the parser's text.
  assert.ok(folder.startsWith(fs.realpathSync(os.tmpdir())), "the corrupt index is written only under the temporary folder");
  fs.mkdirSync(knowledgeDirectory(folder), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(knowledgeDirectory(folder), "index.json"), "{not json", { mode: 0o600 });
  for (const args of [["knowledge", "list", "--folder", folder], ["knowledge", "show", "00000000-0000-4000-8000-000000000000", "--folder", folder]]) {
    const broken = await command(profile, args);
    assert.equal(broken.code, 1);
    assert.deepEqual(err(broken), { code: "KNOWLEDGE_INVALID", message: KNOWLEDGE_MESSAGES.KNOWLEDGE_INVALID });
    assert.equal(JSON.stringify(err(broken)).includes(folder), false);
  }
});

test("the usage names the knowledge commands", async (t) => {
  const result = await command(fixture(t), ["unknown"]);
  assert.equal(result.code, 1);
  assert.match(String(err(result).message), /knowledge list \[--query <text>\] \[--folder <absolute-path>\]\|knowledge show <id> \[--folder <absolute-path>\]/);
});
