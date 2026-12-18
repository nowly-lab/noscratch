// The development service's start (dev-terminal.mts), kept small so it can be tested.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';

// Starting is the loop's explicit start: clear a stop marker (the tray's Stop, or the loop's own
// stop of a leftover service) and a start record the Chrome native host left while no service ran
// (its ensureService authorizes a start, then cancels it; the service refuses a cancelled record
// with START_CANCELLED). Not under the service state lock: a native host start racing this
// delete at the same instant can still cancel the new start; restart pnpm dev then.
export function prepareDevServiceStart(profile: string): void {
  fs.rmSync(path.join(profile, 'service-stopped.json'), { force: true });
  fs.rmSync(path.join(profile, 'service-start.json'), { force: true });
}

// The checkout has no installed browser bridge or runtime artifact: the service runs the checkout's
// bridge (browser-provider.cts) and reports the checkout's product version (installed-versions.cts),
// which the extension built from the same checkout checks. appMain is the loop's Electron main.cjs:
// the reply readiness check counts that Electron as the open Mac app (local-server app-presence.cts).
// toolMode 'files' (`pnpm dev -- --no-mcp`) starts the reply and knowledge LLMs without MCP
// (packages/slack-terminal-runtime/src/tool-mode.cts); 'mcp' never inherits the switch from the shell.
export function devServiceEnv(env: NodeJS.ProcessEnv, version: string, appMain: string, toolMode: DevToolMode): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...env, NOSCRATCH_DEV_BROWSER_BRIDGE: '1', NOSCRATCH_DEV_RUNTIME_VERSION: version, NOSCRATCH_DEV_APP_MAIN: appMain };
  if (toolMode === 'files') result.NOSCRATCH_NO_MCP = '1';
  else delete result.NOSCRATCH_NO_MCP;
  return result;
}

export type DevToolMode = 'mcp' | 'files';
// For a company account where Claude Code's hooks and MCP are not allowed: `npx -y github:nowly-lab/noscratch -- --no-mcp`.
export function devToolMode(argv: readonly string[]): DevToolMode {
  return argv.includes('--no-mcp') ? 'files' : 'mcp';
}

// Quitting the app stops the service too. Without it neither the app nor the extension can connect
// and nothing restarts it, so a service that stops after ready ends the whole loop (Chrome's
// registration included). Before ready, the failed start ends it with exit code 1 instead.
export function serviceExitShutdownCode({ ready, stopping, code }: { ready: boolean; stopping: boolean; code: number | null }): number | null {
  if (!ready || stopping) return null;
  return code === 0 ? 0 : 1;
}

// What the service runs (the dev loop emits these sources to .cjs before starting it). A service
// started from other sources runs other code, so it is restarted instead of reused.
const serviceSources = ['apps/local-server/src', 'packages/slack-terminal-runtime/src'];
// What else decides the code it runs or what it reports: the product version (its runtime version,
// which the extension rebuilt from the same checkout checks), the providers manifest it imports,
// and the dependencies (`npx` runs `pnpm install` after `git pull`).
const serviceInputs = ['product-version.json', 'packages/slack-terminal-providers/manifest.json', 'pnpm-lock.yaml', 'package.json', 'apps/local-server/package.json', 'packages/slack-terminal-runtime/package.json'];
export function serviceSourceHash(root: string): string {
  const hash = createHash('sha256');
  for (const directory of serviceSources) {
    const files = fs.readdirSync(path.join(root, directory), { recursive: true, encoding: 'utf8' })
      .filter((name) => /\.(?:cts|mts)$/.test(name) && !name.endsWith('.d.cts') && !name.endsWith('.d.mts'))
      .sort();
    for (const name of files) {
      hash.update(`${directory}/${name}\0`);
      hash.update(fs.readFileSync(path.join(root, directory, name)));
      hash.update('\0');
    }
  }
  for (const file of serviceInputs) {
    hash.update(`${file}\0`);
    try {
      hash.update(fs.readFileSync(path.join(root, file)));
    } catch {
      hash.update('missing');
    }
    hash.update('\0');
  }
  return hash.digest('hex');
}

// The service this loop started, so the next loop can reuse it (dev-terminal.mts startService).
const DevServiceRecord = z.strictObject({ pid: z.number().int().positive(), sourceHash: z.string().min(1), toolMode: z.enum(['mcp', 'files']) });
export type DevServiceRecord = z.infer<typeof DevServiceRecord>;
const recordFile = (profile: string): string => path.join(profile, 'dev-service.json');
export function readDevServiceRecord(profile: string): DevServiceRecord | null {
  try {
    const parsed = DevServiceRecord.safeParse(JSON.parse(fs.readFileSync(recordFile(profile), 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
export function writeDevServiceRecord(profile: string, record: DevServiceRecord): void {
  const temp = `${recordFile(profile)}.${String(process.pid)}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(record), { mode: 0o600 });
  fs.renameSync(temp, recordFile(profile));
}
export function removeDevServiceRecord(profile: string): void {
  fs.rmSync(recordFile(profile), { force: true });
}

// A running service is reused only when it is the one this loop's record names (same pid as the
// service's descriptor) and it was started from the current sources: then its replies carry on.
export function reusableService({ running, record, descriptorPid, sourceHash, toolMode }: { running: boolean; record: DevServiceRecord | null; descriptorPid: number | null; sourceHash: string; toolMode: DevToolMode }): boolean {
  return running && record !== null && descriptorPid !== null && record.pid === descriptorPid && record.sourceHash === sourceHash && record.toolMode === toolMode;
}

// Stopping the loop leaves the service (and its reply LLMs) running while it holds any reply, the
// way the installed service outlives the app. With none, it stops as before. The offline check
// always leaves nothing behind.
export function keepServiceOnExit({ checkOffline, sessions }: { checkOffline: boolean; sessions: number }): boolean {
  return !checkOffline && sessions > 0;
}
