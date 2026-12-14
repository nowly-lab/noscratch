// The development service's start (dev-terminal.mts), kept small so it can be tested.
import * as fs from 'node:fs';
import * as path from 'node:path';

// Starting is the loop's explicit start: clear a stop marker (the tray's Stop, or the loop's own
// stop of a leftover service) and a start record the Chrome native host left while no service ran
// (its ensureService authorizes a start, then cancels it; the service refuses a cancelled record
// with START_CANCELLED).
export function prepareDevServiceStart(profile: string): void {
  fs.rmSync(path.join(profile, 'service-stopped.json'), { force: true });
  fs.rmSync(path.join(profile, 'service-start.json'), { force: true });
}

// The checkout has no installed browser bridge or runtime artifact: the service runs the checkout's
// bridge (browser-provider.cts) and reports the checkout's product version (installed-versions.cts),
// which the extension built from the same checkout checks.
export function devServiceEnv(env: NodeJS.ProcessEnv, version: string): NodeJS.ProcessEnv {
  return { ...env, NOSCRATCH_DEV_BROWSER_BRIDGE: '1', NOSCRATCH_DEV_RUNTIME_VERSION: version };
}
