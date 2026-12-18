#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  ensureService,
  statusService,
  stopService,
  defaultProfile,
  type EnsureOptions,
  type Probe,
  type ServiceIdentity,
} from "@slack-terminal/runtime/service-owner";
import {
  createSettings,
  providerFor,
} from "@slack-terminal/runtime/settings";
import { readPrivate } from "@slack-terminal/runtime/descriptor";
import { createKnowledgeStore, knowledgeDirectory, knowledgeFailure } from "@slack-terminal/runtime/knowledge";
import type { KnowledgeIndexEntry } from "@slack-terminal/runtime/knowledge-contracts";
import {createCodexMcpConfig,verifyCodexMcpConfig} from '@slack-terminal/runtime/codex-config';
import { serve, type ServeOptions, type Service } from "./main.cjs";
import { doctorClaude } from "./llm-doctor.cjs";
export type CodexCapabilities = { remote: boolean; appServer: boolean; queue: boolean; mcp: boolean; mcpIsolation: boolean };
export type CodexDoctor =
  | { ok: false; code: "CODEX_UNAVAILABLE"; profile: string; node: string; codexPath: null; capabilities: CodexCapabilities; authenticated: false }
  | { ok: boolean; code?: "CODEX_MCP_ISOLATION_UNSUPPORTED"; profile: string; node: string; codexPath: string; version: string | null; capabilities: CodexCapabilities; authenticated: boolean; service: ServiceIdentity | null };
export type DoctorOptions = { profile: string; codexPath?: string | undefined; claudePath?: string | undefined };
export type InstallRequest = { artifact: string; profile: string; activate: boolean; registerHost: boolean };
export type InstallRuntime = (request: InstallRequest) => Promise<unknown>;
type Writer = { write(value: string): unknown };
export type CliDependencies = Partial<ServeOptions> & Omit<EnsureOptions, "profile"> & {
  stdout?: Writer;
  stderr?: Writer;
  probeIdentity?: Probe;
  installRuntime?: InstallRuntime;
  ensureService?: (options: EnsureOptions) => Promise<unknown>;
  statusService?: (options: { profile: string }) => Promise<object | null>;
  stopService?: (options: { profile: string }) => Promise<void>;
  doctor?: (options: DoctorOptions) => Promise<{ ok: boolean }>;
  serve?: (options: ServeOptions) => Promise<Service>;
  mcp?: (options: { profile: string }) => Promise<void>;
  signals?: boolean;
};
function savedCodexPath(raw: string): { value: string | undefined; usable: boolean } {
  const parsed: unknown = JSON.parse(raw);
  const value: unknown = typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "codexPath") : undefined;
  if (!value) return { value: undefined, usable: true };
  // A truthy non-path value is an explicit but unusable selection, never a PATH search.
  return typeof value === "string" ? { value, usable: true } : { value: undefined, usable: false };
}
async function doctor({
  profile,
  codexPath = process.env.SLACK_TERMINAL_CODEX_PATH,
}: DoctorOptions): Promise<CodexDoctor> {
  let explicitUnusable = false;
  if (!codexPath) {
    const raw = readPrivate(path.join(profile, "service-install.json"));
    if (raw !== null) {
      const saved = savedCodexPath(raw);
      codexPath = saved.value;
      explicitUnusable = !saved.usable;
    }
  }
  const candidates = explicitUnusable
    ? []
    : codexPath
    ? [codexPath]
    : (process.env.PATH || "")
        .split(path.delimiter)
        .filter((directory) => path.isAbsolute(directory))
        .map((directory) => path.join(directory, "codex"));
  const executable = candidates.find((file) => {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return path.isAbsolute(file) && fs.statSync(file).isFile();
    } catch {
      return false;
    }
  });
  if (!executable)
    return {
      ok: false,
      code: "CODEX_UNAVAILABLE",
      profile,
      node: process.execPath,
      codexPath: null,
      capabilities: { remote: false, appServer: false, queue: false, mcp: false, mcpIsolation: false },
      authenticated: false,
    };
  const inspect = async (args: string[]): Promise<{ ok: boolean; text: string }> => {
    try {
      const result = await promisify(execFile)(executable, args, {
        timeout: 3000,
        maxBuffer: 1024 * 1024,
      });
      return { ok: true, text: result.stdout + "\n" + result.stderr };
    } catch (error) {
      return { ok: false, text: error instanceof Error ? error.message : String(error) };
    }
  };
  const [version, help, server, queue, auth] = await Promise.all([
    inspect(["--version"]),
    inspect(["--help"]),
    inspect(["app-server", "--help"]),
    inspect(["queue", "--help"]),
    inspect(["login", "status"]),
  ]);
  let mcpIsolation=false;
  try {
    const configured=createCodexMcpConfig({executable,cwd:profile,env:process.env,mcp:{endpoint:'http://127.0.0.1:9/mcp',token:randomBytes(32).toString('hex')}});
    mcpIsolation=await verifyCodexMcpConfig({executable,cwd:profile,configured});
  } catch {}
  const capabilities = {
    remote: help.ok && /\bremote\b/.test(help.text),
    appServer: server.ok && /\bapp-server\b/.test(server.text),
    queue: queue.ok && /\bqueue\b/.test(queue.text) && ["--remote", "--thread", "--message"].every(flag => queue.text.includes(flag)),
    mcp: help.ok && /\bmcp\b/.test(help.text),
    mcpIsolation,
  };
  return {
    ok: version.ok && Object.values(capabilities).every(Boolean) && auth.ok,
    ...(mcpIsolation?{}:{code:"CODEX_MCP_ISOLATION_UNSUPPORTED" as const}),
    profile,
    node: process.execPath,
    codexPath: executable,
    version: version.ok ? version.text.trim() : null,
    capabilities,
    authenticated: auth.ok,
    service: await statusService({ profile }),
  };
}
const invalidArgument = (message: string) => Object.assign(Error(message), { code: "INVALID_ARGUMENT" });
function isInstallerModule(value: unknown): value is { installRuntime: InstallRuntime } {
  return typeof value === "object" && value !== null && "installRuntime" in value && typeof value.installRuntime === "function";
}
async function loadInstaller(artifact: string): Promise<InstallRuntime> {
  const loaded: unknown = await import(pathToFileURL(path.join(artifact, "install.mjs")).href);
  if (!isInstallerModule(loaded)) throw Error("Artifact installer is missing installRuntime");
  return loaded.installRuntime;
}
const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
// Claude Code MCP over stdio: the Mac app's reply operations through the same
// management connection. stdout carries only MCP messages until stdin closes.
async function serveMcp({ profile }: { profile: string }): Promise<void> {
  const { serveManagementMcp } = await import("@slack-terminal/runtime/management-mcp");
  await serveManagementMcp({ profile });
}
async function runCli(argv: string[], dependencies: CliDependencies = {}): Promise<number> {
  const stdout = dependencies.stdout || process.stdout,
    stderr = dependencies.stderr || process.stderr;
  const write = (value: unknown) => stdout.write(JSON.stringify(value) + "\n");
  try {
    const args = [...argv];
    let profile: string | undefined = defaultProfile();
    const index = args.indexOf("--profile");
    if (index !== -1) {
      profile = args[index + 1];
      args.splice(index, 2);
    }
    let startupGeneration: string | undefined;
    const generationIndex = args.indexOf("--startup-generation");
    if (generationIndex !== -1) {
      startupGeneration = args[generationIndex + 1];
      if (
        typeof startupGeneration !== "string" ||
        !/^[A-Za-z0-9-]{1,128}$/.test(startupGeneration)
      )
        throw invalidArgument("--startup-generation requires an identity");
      args.splice(generationIndex, 2);
      if (args[0] !== "serve")
        throw invalidArgument("--startup-generation is only valid for serve");
    }
    if (typeof profile !== "string" || !path.isAbsolute(profile))
      throw invalidArgument("--profile must be absolute");
    const command = args.shift(),
      options = {
        ...dependencies,
        profile,
        ...(startupGeneration === undefined ? {} : { startupGeneration }),
      };
    if (command === "install") {
      const index = args.indexOf("--artifact");
      const artifact = index >= 0 ? args[index + 1] : path.resolve(__dirname, "../..");
      if (artifact === undefined || !path.isAbsolute(artifact)) throw Error("--artifact must be absolute");
      const installer = dependencies.installRuntime || (await loadInstaller(artifact));
      const receipt = await installer({ artifact, profile, activate: !args.includes("--stage"), registerHost: !args.includes("--no-register-host") });
      write(receipt);
      return field(receipt, "status") === "active" && field(receipt, "ready") ? 0 : 1;
    }
    if (command === "start" && args.length === 0) {
      write(
        await (dependencies.ensureService || ensureService)({
          ...options,
          explicitStart: true,
        }),
      );
      return 0;
    }
    if (command === "status" && args.length === 0) {
      const descriptor = await (dependencies.statusService || statusService)(
        options,
      );
      write(descriptor ? { running: true, ...descriptor } : { running: false });
      return descriptor ? 0 : 1;
    }
    if (command === "stop" && args.length === 0) {
      await (dependencies.stopService || stopService)(options);
      write({ stopped: true });
      return 0;
    }
    if (command === "doctor" && args.length === 0) {
      const result = await (dependencies.doctor || doctor)(options);
      write(result);
      return result.ok ? 0 : 1;
    }
    const [subcommand, key, directory] = args;
    if (command === "workspace" && subcommand === "set" && args.length === 3 && key !== undefined && directory !== undefined) {
      if (!path.isAbsolute(directory) || !fs.statSync(directory).isDirectory())
        throw invalidArgument("Workspace path must be an existing absolute directory");
      const value = createSettings({ profile }).setWorkspace(key, {
        name: key,
        provider: providerFor(key),
        path: fs.realpathSync(directory),
      });
      write({ workspaceId: key, ...value });
      return 0;
    }
    if (command === "knowledge") return knowledgeCommand(args, write, stderr);
    if (command === "mcp" && args.length === 0) {
      await (dependencies.mcp || serveMcp)({ profile });
      return 0;
    }
    if (command === "serve" && args.length === 0) {
      const managed = path.join(profile, "workspaces");
      fs.mkdirSync(managed, { recursive: true, mode: 0o700 });
      const service = await (dependencies.serve || serve)({
        ...options,
        staticRoot:
          dependencies.staticRoot || path.resolve(__dirname, "../static"),
        defaultCwd: dependencies.defaultCwd || managed,
      });
      write({ event: "ready", ...service.descriptor });
      const stop = () => {
        // closed carries shutdown failure to the command's error/exit handler.
        void service.stop().catch(() => {});
      };
      if (dependencies.signals !== false) {
        process.once("SIGTERM", stop);
        process.once("SIGINT", stop);
      }
      try {
        await service.closed;
      } finally {
        process.off("SIGTERM", stop);
        process.off("SIGINT", stop);
      }
      return 0;
    }
    throw invalidArgument(
      "Usage: slack-terminal serve|start|status|stop|doctor|mcp|install [--artifact <absolute-dir>] [--stage]|workspace set <key> <path>|knowledge list [--query <text>] [--folder <absolute-path>]|knowledge show <id> [--folder <absolute-path>] [--profile <absolute-path>]",
    );
  } catch (error) {
    const code = field(error, "code");
    stderr.write(
      JSON.stringify({
        code: code || "SERVICE_ERROR",
        message: field(error, "message"),
      }) + "\n",
    );
    return 1;
  }
}
// Saved knowledge, read offline from a working folder's knowledge/ (no service needed): --folder,
// or the folder the command runs in. Entries saved without a workspace (before this moved out of
// the profile) are listed too. Store failures are reported by fixed code and message only.
const knowledgeView = (entry: KnowledgeIndexEntry) => {
  const { digest: _digest, ...rest } = entry;
  return { ...rest, savedAt: new Date(entry.savedAt).toISOString() };
};
const KNOWLEDGE_USAGE = "Usage: slack-terminal knowledge list [--query <text>] [--folder <absolute-path>]|knowledge show <id> [--folder <absolute-path>]";
function knowledgeCommand(argv: string[], write: (value: object) => void, stderr: { write(value: string): void }): number {
  const args = [...argv];
  let folder = process.cwd();
  // The option, not a "--folder" given as the value of --query.
  const at = args.findIndex((value, index) => value === "--folder" && args[index - 1] !== "--query");
  if (at !== -1) {
    const given = args[at + 1];
    if (given === undefined || !path.isAbsolute(given)) throw invalidArgument(KNOWLEDGE_USAGE);
    // A path through a link (~/work, a moved profile) means the folder it leads to; one that does
    // not resolve is kept, and the store refuses it.
    try { folder = fs.realpathSync(given); } catch { folder = given; }
    args.splice(at, 2);
  }
  const [subcommand, ...rest] = args;
  let run: () => object;
  if (subcommand === "list" && (rest.length === 0 || (rest.length === 2 && rest[0] === "--query" && rest[1] !== undefined))) {
    const query = rest[1];
    run = () => ({ directory: knowledgeDirectory(folder), entries: createKnowledgeStore({ folder }).search({ limit: 2000, ...(query === undefined ? {} : { query }) }).map(knowledgeView) });
  } else if (subcommand === "show" && rest.length === 1 && rest[0] !== undefined) {
    const id = rest[0];
    run = () => { const { text, ...entry } = createKnowledgeStore({ folder }).read(id); return { entry: { ...knowledgeView(entry), text } }; };
  } else throw invalidArgument(KNOWLEDGE_USAGE);
  let value: object;
  try { value = run(); }
  catch (error) { stderr.write(JSON.stringify(knowledgeFailure(error)) + "\n"); return 1; }
  write(value);
  return 0;
}
if (require.main === module)
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
async function doctorLlms(options: DoctorOptions) {const [codex,claude]=await Promise.all([doctor(options),doctorClaude(options)]);return {...codex,ok:codex.ok||claude.ok,authenticated:codex.authenticated||claude.authenticated,codex,claude};}
export { runCli, doctor, doctorLlms };
