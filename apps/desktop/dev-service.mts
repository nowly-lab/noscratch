// The development service's start (dev-terminal.mts), kept small so it can be tested.
import * as fs from 'node:fs';
import * as path from 'node:path';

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
export function devServiceEnv(env: NodeJS.ProcessEnv, version: string, appMain: string): NodeJS.ProcessEnv {
  return { ...env, NOSCRATCH_DEV_BROWSER_BRIDGE: '1', NOSCRATCH_DEV_RUNTIME_VERSION: version, NOSCRATCH_DEV_APP_MAIN: appMain };
}

// Quitting the app stops the service too. Without it neither the app nor the extension can connect
// and nothing restarts it, so a service that stops after ready ends the whole loop (Chrome's
// registration included). Before ready, the failed start ends it with exit code 1 instead.
export function serviceExitShutdownCode({ ready, stopping, code }: { ready: boolean; stopping: boolean; code: number | null }): number | null {
  if (!ready || stopping) return null;
  return code === 0 ? 0 : 1;
}
