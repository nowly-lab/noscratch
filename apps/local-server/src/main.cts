import { createServiceBrowser } from "./browser-provider.cjs";
import { startExtensionAllowlist } from "@slack-terminal/runtime/extension-allowlist";
import type { BrowserSupervisor } from "@slack-terminal/runtime/browser-supervisor";
import * as os from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";
import { createRuntime, type Descriptor, type PtyOptions, type Runtime, type RuntimeOptions } from "@slack-terminal/runtime/runtime";
import { createChildOwner } from "@slack-terminal/runtime/owned-children";
import {spawnClaudeProcess} from "@slack-terminal/runtime/claude-process";
import { spawnCodexProcess } from "@slack-terminal/runtime/codex-process";
import {
  acquireProfileLock,
  probeIdentity,
  serviceStartupGeneration,
  publishServiceDescriptor,
} from "@slack-terminal/runtime/service-owner";
import { managementCredential } from "@slack-terminal/runtime/settings";
import { toolModeFromEnv } from "@slack-terminal/runtime/tool-mode";
import {
  privateProfile,
  readDescriptor,
  failure,
} from "@slack-terminal/runtime/descriptor";
import { createObservability } from "@slack-terminal/runtime/observability";
import type { Pty, SpawnPty, SpawnReply } from "@slack-terminal/runtime/types";
import {resolveLlmPath,checkLlmReadiness} from './llm-readiness.cjs';
export type ServeOptions = Omit<RuntimeOptions, "management"> & {
  startupGeneration?: string;
  timeoutMs?: number;
  claudePath?: string;
  codexPath?: string;
  /** Follow unpacked Noscratch extensions loaded in Chrome (default on). */
  extensionAllowlist?: boolean;
};
export type Service = { descriptor: Descriptor; runtime: Runtime; stop(): Promise<void>; closed: Promise<void> };
export type ReplyAdapter = (prompt: string, options: PtyOptions, spawnPty: SpawnPty) => Pty;
export type ReplyAdapters = { claude: ReplyAdapter; codex: ReplyAdapter };
function createReplyLauncher(options: { profile: string; claudePath?: string | undefined; codexPath?: string | undefined },spawnPty: SpawnPty,adapters: ReplyAdapters={claude:spawnClaudeProcess,codex:spawnCodexProcess}): SpawnReply{
 return (prompt,ptyOptions)=>{
  const llm=ptyOptions.llm==='claude'?'claude':'codex';
  const executable=resolveLlmPath({profile:options.profile,llm,executable:llm==='claude'?options.claudePath:options.codexPath});
  return adapters[llm](prompt,llm==='claude'?{...ptyOptions,claudePath:executable}:{...ptyOptions,codexPath:executable},spawnPty);
 };
}
function stringField(raw: string, key: string): string | undefined {
  const value: unknown = JSON.parse(raw);
  const result: unknown = typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
  return typeof result === "string" ? result : undefined;
}
function telemetryRelease(): string | undefined {
  try {
    return stringField(fs.readFileSync(path.resolve(__dirname, "../../observability.json"), "utf8"), "appVersion");
  } catch {
    return stringField(fs.readFileSync(path.resolve(__dirname, "../package.json"), "utf8"), "version");
  }
}
async function serve(options: ServeOptions): Promise<Service> {
  const { profile } = options;
  privateProfile(profile);
  const telemetry=createObservability({profile,configFile:path.resolve(__dirname,'../../observability.json'),release:telemetryRelease()});
  const generation = serviceStartupGeneration({
    profile,
    expected: options.startupGeneration,
  });
  const release = await acquireProfileLock({
    profile,
    name: "service-running.lock",
    timeoutMs: options.timeoutMs ?? 10000,
  });
  const children = createChildOwner();
  let runtime: Runtime | undefined, descriptor: Descriptor | undefined, stopping: Promise<void> | undefined, finish: (error?: unknown) => void = () => {};
  let browser: BrowserSupervisor | null = null, allowlist: { close(): void } | undefined;
  const closed = new Promise<void>((resolve, reject) => {
    finish = (error) => (error ? reject(error) : resolve());
  });
  // API callers may observe stop() directly; the CLI observes closed instead.
  void closed.catch(() => {});
  async function stop(): Promise<void> {
    if (!stopping)
      stopping = (async () => {
        try {
          try {
            allowlist?.close();
            await runtime?.stop();
          } finally {
            await children.stop();
          }
        } finally {
          try {
            if (
              descriptor &&
              readDescriptor(profile)?.instanceId === descriptor.instanceId
            )
              fs.unlinkSync(path.join(profile, "service.json"));
          } finally {
            await release();
          }
        }
      })();
    stopping.then(
      () => finish(),
      (error: unknown) => finish(error),
    );
    return stopping;
  }
  try {
    const token = managementCredential({ profile, create: true });
    if (token === null) throw failure("START_FAILED", "Management credential is unavailable");
    const spawnPty = children.spawnPty(options.spawnPty);
    const spawnReply=children.spawnReply(options.spawnReply||createReplyLauncher(options,spawnPty));
    const started = await createRuntime({
      ...options,
      checkLlm:options.checkLlm||((llm)=>checkLlmReadiness({...options,profile,llm})),
      onDiagnostic: diagnostic=>{telemetry.report(diagnostic,{surface:'runtime',operation:'unknown'});options.onDiagnostic?.(diagnostic);},
      providerFactory: options.providerFactory || (() => (browser = createServiceBrowser({ profile }))),
      spawnPty,
      spawnReply,
      management: { token, status: () => descriptor, stop },
      // `npx ... -- --no-mcp` (development mode): reply LLMs get no MCP server (tool-mode.cts).
      toolMode: options.toolMode ?? toolModeFromEnv(process.env),
    });
    runtime = started;
    let timer: NodeJS.Timeout | undefined;
    let current: Descriptor;
    try {
      current = await Promise.race([
        started.start(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                failure(
                  "START_TIMEOUT",
                  "Foreground service startup exceeded deadline",
                ),
              ),
            options.timeoutMs ?? 10000,
          );
        }),
      ]);
      descriptor = current;
    } finally {
      clearTimeout(timer);
    }
    const identity = await probeIdentity({
      descriptor: current,
      credential: token,
      timeoutMs: Math.min(options.timeoutMs ?? 10000, 1000),
    });
    if (!identity)
      throw failure(
        "START_FAILED",
        "Foreground service failed authenticated identity check",
      );
    await publishServiceDescriptor({
      profile,
      generation,
      descriptor: current,
      timeoutMs: options.timeoutMs ?? 10000,
    });
    // Published and answering: replies saved before the last stop start again now, off the startup path.
    void started.resumeSaved().catch(error => telemetry.report(error, { surface: "runtime", operation: "unknown" }));
    // Chrome derives a manual ZIP extension's ID from its folder; allow the Noscratch ones the user loaded.
    if (options.extensionAllowlist !== false)
      allowlist = startExtensionAllowlist({
        home: os.homedir(),
        profile,
        refreshBridge: ids => browser?.refreshExtensionIds(ids),
        onError: error => telemetry.report(error, { surface: "runtime", operation: "unknown" }),
      });
    return { descriptor: current, runtime: started, stop, closed };
  } catch (error) {
    await stop();
    throw error;
  }
}
export { serve,createReplyLauncher };
