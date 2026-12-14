// Which browser bridge the service runs for the Chrome extension. An installed runtime names its
// bridge in the profile's private install records (createPackagedBrowser). Development mode
// (`pnpm dev`) has no installation, so it runs this checkout's own bridge module instead: only
// when the loop asks for it (NOSCRATCH_DEV_BROWSER_BRIDGE=1, an environment Chrome cannot set:
// the native host only reaches a running service or launchctl), offline, outside the packaged
// Electron app, and for a profile with no install records (service-install.json).
import * as fs from "node:fs";
import * as path from "node:path";
import { createPackagedBrowser } from "@slack-terminal/runtime/packaged-browser";
import { createBrowserSupervisor, type BrowserSupervisor, type BrowserSupervisorOptions } from "@slack-terminal/runtime/browser-supervisor";

export type ServiceBrowserOptions = {
  profile: string;
  env?: NodeJS.ProcessEnv;
  nodePath?: string;
  resolveBridge?: () => string;
  hasInstallRecord?: (profile: string) => boolean;
  createPackaged?: (options: { profile: string }) => BrowserSupervisor | null;
  createSupervisor?: (options: Pick<BrowserSupervisorOptions, "entrypoint" | "nodePath" | "profile">) => BrowserSupervisor | null;
};

export function createServiceBrowser({
  profile,
  env = process.env,
  nodePath = process.execPath,
  resolveBridge = () => require.resolve("@slack-terminal/runtime/browser-bridge"),
  hasInstallRecord = (dir) => fs.existsSync(path.join(dir, "service-install.json")),
  createPackaged = createPackagedBrowser,
  createSupervisor = createBrowserSupervisor,
}: ServiceBrowserOptions): BrowserSupervisor | null {
  const development = env.NOSCRATCH_DEV_BROWSER_BRIDGE === "1" && env.NOSCRATCH_OFFLINE === "1" && env.SLACK_TERMINAL_INSTALLED !== "1" && !hasInstallRecord(profile);
  return development ? createSupervisor({ entrypoint: resolveBridge(), nodePath, profile }) : createPackaged({ profile });
}
