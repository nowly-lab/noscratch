// Development mode's Chrome connection. Chrome has one native messaging registration per Mac
// (NativeMessagingHosts/com.nowly.slack_terminal.json). While `pnpm dev` runs, it points that
// registration at a launcher in the checkout profile, so the unpacked extension built into
// .dwarf/terminal/extension reaches the checkout's service, not the installed app. On exit the
// registration this loop replaced comes back, or the registration is removed if there was none.
// The running service keeps allowed_origins current (startExtensionAllowlist matches our launcher).
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type NativeHostPaths = { hostDirectory: string; profile: string; root: string; nodePath: string };
export type ReleaseResult = 'restored' | 'removed' | 'foreign';

const HOST_NAME = 'com.nowly.slack_terminal';
const registrationFile = (hostDirectory: string): string => path.join(hostDirectory, `${HOST_NAME}.json`);
const launcherFor = (profile: string): string => path.join(profile, 'bin', 'chrome-native-host');
const savedFile = (profile: string): string => path.join(profile, 'native-host-previous.json');
// Every development-mode launcher sits at <checkout>/.dwarf/terminal/profile/bin/chrome-native-host.
const isDevLauncher = (file: string): boolean => file.endsWith(path.join('.dwarf', 'terminal', 'profile', 'bin', 'chrome-native-host'));
const shellQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

function readRegistration(file: string): { raw: string; path: unknown } | null {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  try {
    const value: unknown = JSON.parse(raw);
    return { raw, path: typeof value === 'object' && value !== null ? Reflect.get(value, 'path') : undefined };
  } catch {
    return { raw, path: undefined };
  }
}

function writePrivate(file: string, content: string, mode: number): void {
  const temp = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(temp, content, { mode, flag: 'wx' });
  fs.chmodSync(temp, mode);
  fs.renameSync(temp, file);
}

/** Points Chrome's registration at the checkout profile's launcher; saves a registration of another app once. */
export function claimNativeHost({ hostDirectory, profile, root, nodePath }: NativeHostPaths, origins: readonly string[]): { launcherPath: string; previous: boolean } {
  const launcherPath = launcherFor(profile);
  const bin = path.dirname(launcherPath);
  fs.mkdirSync(bin, { recursive: true, mode: 0o700 });
  const hostModule = path.join(root, 'packages/slack-terminal-runtime/src/native-host.cjs');
  // Offline like every other development-mode process: no reporting, whatever Chrome's environment holds.
  writePrivate(
    path.join(bin, 'native-host.cjs'),
    [
      '// Written by pnpm dev (apps/desktop/dev-native-host.mts): Chrome starts this through chrome-native-host.',
      "'use strict';",
      `const host = require(${JSON.stringify(hostModule)});`,
      `const profile = ${JSON.stringify(profile)};`,
      // No observability config: NOSCRATCH_OFFLINE=1 (set by the launcher) turns reporting off.
      "if (!host.serve(process.stdin, process.stdout, process.argv[2], host.createNativeHost({ profile }))) process.exitCode = 1;",
      '',
    ].join('\n'),
    0o600,
  );
  writePrivate(
    launcherPath,
    `#!/bin/sh\nNOSCRATCH_OFFLINE=1\nexport NOSCRATCH_OFFLINE\nunset NOSCRATCH_POSTHOG_TOKEN\nexec ${shellQuote(nodePath)} ${shellQuote(path.join(bin, 'native-host.cjs'))} "$@"\n`,
    0o755,
  );
  fs.mkdirSync(hostDirectory, { recursive: true });
  const file = registrationFile(hostDirectory);
  const current = readRegistration(file);
  const saved = savedFile(profile);
  if (!current) fs.rmSync(saved, { force: true });
  else if (current.path === launcherPath) {
    // After a crash the registration is still ours: keep what was saved before it.
  } else if (typeof current.path === 'string' && isDevLauncher(current.path)) {
    // Another checkout's dev mode holds it: take over what that checkout saved, so the installed
    // app's registration comes back whichever of the two stops last.
    const inherited = readRegistration(path.join(path.dirname(path.dirname(current.path)), 'native-host-previous.json'));
    if (inherited) writePrivate(saved, inherited.raw, 0o600);
    else fs.rmSync(saved, { force: true });
  } else writePrivate(saved, current.raw, 0o600);
  writePrivate(file, JSON.stringify({ name: HOST_NAME, description: 'Noscratch local connection (development mode)', path: launcherPath, type: 'stdio', allowed_origins: [...origins] }), 0o600);
  return { launcherPath, previous: fs.existsSync(savedFile(profile)) };
}

/** Gives the registration back when it is still ours; leaves one that another app has taken over. */
export function releaseNativeHost({ hostDirectory, profile }: Pick<NativeHostPaths, 'hostDirectory' | 'profile'>): ReleaseResult {
  const file = registrationFile(hostDirectory);
  const current = readRegistration(file);
  if (current && current.path !== launcherFor(profile)) {
    // Another app or checkout holds the registration now. A checkout that took over from us
    // inherited what we saved; an app that took it back made our copy out of date.
    fs.rmSync(savedFile(profile), { force: true });
    return 'foreign';
  }
  const saved = readRegistration(savedFile(profile));
  if (saved) {
    writePrivate(file, saved.raw, 0o600);
    fs.rmSync(savedFile(profile), { force: true });
    return 'restored';
  }
  fs.rmSync(file, { force: true });
  return 'removed';
}
