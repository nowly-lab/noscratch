import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { errorCode, field, verifyArtifact } from './build.mts';
import {
  captureRecovery,
  planRecoveryFile,
  recordSettingsMigration,
  readRecovery,
  restoreRecovery,
  saveRecovery,
  type AcquireProfileLock,
  type AtomicWrite,
  type ReadPrivate,
  type SettingsMigration,
} from './recovery.mts';
const run = promisify(execFile);
// Runtime modules are loaded from the artifact being installed, never imported
// statically: their shapes are checked at this trust boundary.
export type DescriptorModule = { privateProfile(profile: string): string; atomicWrite: AtomicWrite; readPrivate: ReadPrivate };
export type LaunchAgentAdapter = { remove(input: { profile: string }): Promise<void> };
export type ServiceOwnerModule = {
  acquireProfileLock: AcquireProfileLock;
  readServiceUpdate(options: { profile: string }): object | null;
  statusService(options: { profile: string }): Promise<object | null>;
  prepareServiceUpdate(options: { profile: string }): Promise<{ status: string }>;
  createLaunchAgent(): LaunchAgentAdapter;
  serviceLabel(profile: string): string;
};
export type ExtensionOriginsModule = { allowedExtensionOrigins(home?: string): string[]; fixedExtensionOrigins(home?: string): string[]; isAllowedExtensionOrigin(origin: string | undefined, home?: string): boolean };
export type SettingsModule = { createSettings(options: { profile: string; onMigration?: (change: SettingsMigration) => void }): unknown };
export type LlmCheck = { ok: boolean; authenticated?: boolean | null; code?: string | null };
export type DoctorReport = LlmCheck & { codexPath?: string | null; codex?: LlmCheck; claude?: LlmCheck & { claudePath?: string | null } };
export type Doctor = (options: { profile: string }) => Promise<DoctorReport>;
type CliModule = { doctorLlms?: Doctor; doctor?: Doctor };
const hasFunctions = (value: unknown, names: string[]): boolean =>
  typeof value === 'object' && value !== null && names.every(name => typeof field(value, name) === 'function');
export function isDescriptorModule(value: unknown): value is DescriptorModule {
  return hasFunctions(value, ['privateProfile', 'atomicWrite', 'readPrivate']);
}
export function isServiceOwnerModule(value: unknown): value is ServiceOwnerModule {
  return hasFunctions(value, ['acquireProfileLock', 'readServiceUpdate', 'statusService', 'prepareServiceUpdate', 'createLaunchAgent', 'serviceLabel']);
}
export function isExtensionOriginsModule(value: unknown): value is ExtensionOriginsModule {
  return hasFunctions(value, ['allowedExtensionOrigins', 'fixedExtensionOrigins', 'isAllowedExtensionOrigin']);
}
function isSettingsModule(value: unknown): value is SettingsModule {
  return hasFunctions(value, ['createSettings']);
}
function isCliModule(value: unknown): value is CliModule {
  // Both optional members must be absent or callable, and at least one must be callable.
  if (typeof value !== 'object' || value === null) return false;
  const members = ['doctorLlms', 'doctor'].map(name => field(value, name));
  return members.every(member => member === undefined || typeof member === 'function') && members.some(member => typeof member === 'function');
}
export function loadRuntimeModule<T>(artifact: string, id: string, guard: (value: unknown) => value is T): T {
  const loaded: unknown = runtimeRequire(artifact)(id);
  if (!guard(loaded)) throw Error('Unsupported runtime module: ' + id);
  return loaded;
}
const parseJson = (raw: string): unknown => {
  const value: unknown = JSON.parse(raw);
  return value;
};
async function legacyAppRunning(profile: string): Promise<boolean> {
  if (profile !== path.join(os.homedir(), 'Library/Application Support/Slack Terminal')) return false;
  const { stdout } = await run('/bin/ps', ['-axo', 'command=']);
  return stdout.split('\n').some(row => ['/Applications/Slack Terminal.app/Contents/MacOS/Electron','/Applications/Noscratch.app/Contents/MacOS/Electron','/Applications/Noscratch.app/Contents/MacOS/Noscratch'].some(executable => row.trim() === executable || row.trim().startsWith(executable+' ')));
}
const shellQuote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'";
// This module ships inside the artifact. Runtime dependencies resolve there,
// or from the workspace for development tests; never from a global installation.
function runtimeRequire(artifact: string): NodeJS.Require {
  return createRequire(path.join(artifact, 'package.json'));
}
export type InstallOptions = {
  artifact: string;
  profile: string;
  activate?: boolean;
  registerHost?: boolean;
  hostDirectory?: string;
  /** Home whose canonical unpacked extension folder is allowed (default: the current user's). */
  home?: string;
  healthCheck?: (input: { release: string; profile: string }) => Promise<void>;
  doctor?: Doctor;
  statusService?: (options: { profile: string }) => Promise<object | null>;
  launchAgent?: LaunchAgentAdapter;
  legacySessionCheck?: (profile: string) => Promise<boolean>;
};
type ReceiptBase = {
  version: string | undefined;
  platform: string;
  arch: string;
  nodeABI: string | undefined;
  artifactHash: string;
  backup: string | null;
  activeVersion: string | null;
  previousRelease: string | null;
  release: string;
  extensionSource: string;
  status: 'staged';
  codex?: { ok: boolean; authenticated: boolean | null; code: string | null };
  claude?: { ok: boolean; authenticated: boolean | null | undefined; code: string | null | undefined };
};
export type StagedReceipt = ReceiptBase & { reason: string };
export type ActiveReceipt = Omit<ReceiptBase, 'activeVersion' | 'status' | 'backup'> & { backup: string; status: 'active'; activeVersion: string; ready: boolean; nextSteps: string[] };
export type InstallReceipt = StagedReceipt | ActiveReceipt;
type ServiceRecord = {
  version: 1;
  installationId: string;
  artifactId: string;
  nodePath: string;
  launcherPath: string;
  codexPath?: string | null;
  claudePath?: string | null;
};
export async function installRuntime({
  artifact,
  profile,
  activate = false,
  registerHost = true,
  hostDirectory,
  home = os.homedir(),
  healthCheck,
  doctor,
  statusService,
  launchAgent,
  legacySessionCheck = legacyAppRunning,
}: InstallOptions): Promise<InstallReceipt> {
  if (!path.isAbsolute(artifact) || !path.isAbsolute(profile)) throw Error('Artifact and profile must be absolute');
  artifact = await fs.realpath(artifact);
  const manifest = await verifyArtifact(artifact);
  const { platform, arch } = manifest;
  if (platform !== process.platform || arch !== process.arch || platform === undefined || arch === undefined)
    throw Error('Artifact platform/architecture mismatch');
  const { privateProfile, atomicWrite, readPrivate } = loadRuntimeModule(artifact, '@slack-terminal/runtime/descriptor', isDescriptorModule);
  const owner = loadRuntimeModule(artifact, '@slack-terminal/runtime/service-owner', isServiceOwnerModule);
  const extensionOrigins = loadRuntimeModule(artifact, '@slack-terminal/runtime/extension-origins', isExtensionOriginsModule);
  privateProfile(profile);
  profile = await fs.realpath(profile);
  const releaseLock = await owner.acquireProfileLock({ profile });
  let runningLock: (() => Promise<void>) | undefined;
  try {
    // Validate persistent admission before any activation work; malformed state
    // is never treated as an expired update or silently removed.
    owner.readServiceUpdate({ profile });
    const runtimeDir = path.join(profile, 'runtime');
    privateProfile(runtimeDir);
    const versions = path.join(runtimeDir, 'versions');
    privateProfile(versions);
    const release = path.join(versions, manifest.runtimeHash);
    try {
      await fs.access(release);
      await verifyArtifact(release);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
      const temp = await fs.mkdtemp(path.join(versions, '.stage-'));
      try {
        await fs.cp(artifact, temp, { recursive: true, verbatimSymlinks: true });
        await verifyArtifact(temp);
        await fs.rename(temp, release);
      } catch (e) {
        await fs.rm(temp, { recursive: true, force: true });
        throw e;
      }
    }
    const activeFile = path.join(profile, 'runtime-active.json');
    const previousRaw = readPrivate(activeFile);
    const previous = previousRaw ? parseJson(previousRaw) : null;
    const previousId = field(previous, 'artifactId');
    if (previous && typeof previousId !== 'string') throw Error('Invalid runtime-active.json');
    const receipt: ReceiptBase = {
      version: manifest.version,
      platform,
      arch,
      nodeABI: manifest.nodeABI,
      artifactHash: manifest.runtimeHash,
      backup: null,
      activeVersion: typeof previousId === 'string' && previousId ? previousId : null,
      previousRelease: typeof previousId === 'string' ? path.join(versions, previousId) : null,
      release,
      extensionSource: path.join(release, 'extension'),
      status: 'staged',
    };
    const staged = (reason: string): StagedReceipt => ({ ...receipt, reason });
    if (!activate) return staged('ACTIVATION_NOT_REQUESTED');
    if (await (statusService || owner.statusService)({ profile })) return staged('SERVICE_RUNNING');
    if (await legacySessionCheck(profile)) return staged('LEGACY_SESSIONS_RUNNING');
    try {
      runningLock = await owner.acquireProfileLock({ profile, name: 'service-running.lock', timeoutMs: 100 });
    } catch (error) {
      if (errorCode(error) === 'PROFILE_LOCKED') return staged('SERVICE_BUSY');
      throw error;
    }
    const metadata = [
      'service-install.json',
      'service-update.json',
      'browser-bridge-install.json',
      'opentabs-install.json',
      'runtime-active.json',
      'workspace-folders.json',
      'workspace-folders.json.v1.bak',
    ];
    const old = new Map(metadata.map(name => [name, readPrivate(path.join(profile, name))]));
    const oldServiceRaw = old.get('service-install.json');
    const oldService = oldServiceRaw ? parseJson(oldServiceRaw) : null;
    const oldInstallationId = field(oldService, 'installationId');
    const installationId = typeof oldInstallationId === 'string' && oldInstallationId ? oldInstallationId : randomUUID();
    const backup = path.join(
      profile,
      'runtime-backups',
      new Date().toISOString().replaceAll(':', '-') + '-' + randomUUID(),
    );
    privateProfile(backup);
    for (const [name, content] of old) if (content !== null) atomicWrite(path.join(backup, name), content);
    const profileSnapshot = path.join(backup, 'profile-state');
    privateProfile(profileSnapshot);
    // Existing user workspaces and generated/runtime/browser caches are not migration inputs.
    // Preserve all root private state, including old connection and device credentials.
    for (const entry of await fs.readdir(profile, { withFileTypes: true })) {
      if (entry.isFile()) {
        await fs.copyFile(path.join(profile, entry.name), path.join(profileSnapshot, entry.name));
        await fs.chmod(path.join(profileSnapshot, entry.name), 0o600);
      }
    }
    receipt.backup = backup;
    const bin = path.join(profile, 'bin');
    privateProfile(bin);
    const launcherPath = path.join(bin, 'launcher.cjs');
    const service: ServiceRecord = {
      version: 1,
      installationId,
      artifactId: manifest.runtimeHash,
      nodePath: path.join(release, 'bin/node'),
      launcherPath,
    };
    const open = {
      version: 1,
      protocolVersion: 2,
      installationId,
      artifactId: manifest.runtimeHash,
      nodePath: service.nodePath,
      entrypoint: createRequire(path.join(release, 'package.json')).resolve('@slack-terminal/runtime/browser-bridge'),
    };
    const hostDir =
      hostDirectory || path.join(os.homedir(), 'Library/Application Support/Google/Chrome/NativeMessagingHosts');
    const hostFile = path.join(hostDir, 'com.nowly.slack_terminal.json');
    const transaction = path.join(profile, 'runtime-installing.json');
    if (readPrivate(transaction) !== null)
      throw Error('Interrupted installation: restore its private recovery snapshot before retrying');
    if (registerHost) {
      const hostBefore = readPrivate(hostFile);
      if (hostBefore !== null) {
        const existing = parseJson(hostBefore);
        const origins = field(existing, 'allowed_origins');
        if (
          field(existing, 'name') !== 'com.nowly.slack_terminal' ||
          ![path.join(profile, 'chrome-native-host'), path.join(bin, 'chrome-native-host')].some(file => file === field(existing, 'path')) ||
          !(Array.isArray(origins) && origins.some(origin => typeof origin === 'string' && extensionOrigins.isAllowedExtensionOrigin(origin, home)))
        )
          throw Error('Foreign native host registration');
      }
      await fs.mkdir(hostDir, { recursive: true });
    }
    const snapshot = captureRecovery({
      profile,
      backup,
      hostFile: registerHost ? hostFile : null,
      artifactId: manifest.runtimeHash,
      readPrivate,
      atomicWrite,
    });
    const write = (key: string, value: unknown, mode = 0o600) => {
      planRecoveryFile(snapshot, key, value, mode, atomicWrite);
      atomicWrite(key === 'nativeHost' ? hostFile : path.join(profile, key), value);
    };
    atomicWrite(transaction, { backup, artifactId: manifest.runtimeHash });
    try {
      await (
        healthCheck ||
        (async () => {
          await run(service.nodePath, [path.join(release, 'smoke.cjs')], {
            env: { PATH: '', HOME: os.homedir() },
            cwd: release,
            timeout: 30000,
          });
        })
      )({ release, profile });
      const cli = doctor ? null : loadRuntimeModule(artifact, './cli/src/cli.cjs', isCliModule);
      const runDoctor = doctor || cli?.doctorLlms || cli?.doctor;
      if (!runDoctor) throw Error('Unsupported runtime module: ./cli/src/cli.cjs');
      const codex = await runDoctor({ profile });
      service.codexPath = codex.codexPath || null;
      if(codex.claude)service.claudePath=codex.claude.claudePath||null;
      const codexResult=codex.codex||codex;
      receipt.codex = { ok: codexResult.ok, authenticated: codexResult.authenticated ?? null, code: codexResult.code ?? null };
      if(codex.claude)receipt.claude={ok:codex.claude.ok,authenticated:codex.claude.authenticated,code:codex.claude.code};
      loadRuntimeModule(artifact, '@slack-terminal/runtime/settings', isSettingsModule).createSettings({
        profile,
        onMigration: change => recordSettingsMigration(snapshot, readPrivate, atomicWrite, change),
      });
      // Verify using OLD metadata before changing paths. The adapter refuses
      // foreign registrations and any job with a running process.
      if (oldService) await (launchAgent || owner.createLaunchAgent()).remove({ profile });
      else if (process.platform === 'darwin' && !launchAgent) {
        try {
          await run('/bin/launchctl', ['print', `gui/${process.getuid?.()}/${owner.serviceLabel(profile)}`]);
          throw Error('Unowned existing LaunchAgent registration');
        } catch (e) {
          const code = errorCode(e);
          if (code !== 3 && code !== 113) throw e;
        }
      }
      // The launchers are checked TypeScript (templates/*.cts) emitted by tsc and
      // shipped in the verified release; they derive the profile from their own
      // location, so no per-install values are interpolated into code.
      write('bin/launcher.cjs', await fs.readFile(path.join(release, 'templates/launcher.cjs'), 'utf8'));
      write('bin/native-host.cjs', await fs.readFile(path.join(release, 'templates/native-host.cjs'), 'utf8'));
      // Shell exec needs no PATH or external interpreter beyond macOS /bin/sh.
      const shim = (name: string) =>
        `#!/bin/sh\nexec ${shellQuote(path.join(profile, 'runtime/current/bin/node'))} ${shellQuote(path.join(bin, name))} "$@"\n`;
      for (const [name, target] of [
        ['slack-terminal', 'launcher.cjs'],
        ['chrome-native-host', 'native-host.cjs'],
      ] as const) {
        write('bin/' + name, shim(target), 0o700);
        await fs.chmod(path.join(bin, name), 0o700);
      }
      write('service-install.json', service);
      write('browser-bridge-install.json', open);
      write('runtime-active.json', {
        artifactId: manifest.runtimeHash,
        installationId,
        activationId: snapshot.activationId,
      });
      const current = path.join(runtimeDir, 'current'),
        temp = current + '.' + randomUUID();
      const currentExpected = path.relative(runtimeDir, release);
      snapshot.currentExpected = currentExpected;
      saveRecovery(snapshot, atomicWrite);
      await fs.symlink(currentExpected, temp);
      await fs.rename(temp, current);
      if (registerHost)
        write('nativeHost', {
          name: 'com.nowly.slack_terminal',
          description: 'Noscratch local connection',
          path: path.join(bin, 'chrome-native-host'),
          type: 'stdio',
          allowed_origins: extensionOrigins.allowedExtensionOrigins(home),
        });
      // Commit admission release only after the new immutable release and all
      // activation pointers/registrations have been verified. The transaction
      // marker still blocks starts if interruption occurs between these deletes.
      await verifyArtifact(release);
      if (owner.readServiceUpdate({ profile })) {
        planRecoveryFile(snapshot, 'service-update.json', null, 0o600, atomicWrite);
        await fs.unlink(path.join(profile, 'service-update.json'));
      }
      await fs.unlink(transaction);
      return {
        ...receipt,
        backup,
        status: 'active',
        activeVersion: manifest.runtimeHash,
        ready: codex.ok,
        nextSteps: codex.ok
          ? []
          : [
              'Install Claude Code and run claude auth login, or install Codex and run codex login. Select the installed LLM in the extension reply settings.',
            ],
      };
    } catch (error) {
      await restoreRecovery(snapshot, { readPrivate, atomicWrite, acquireProfileLock: owner.acquireProfileLock });
      throw error;
    }
  } finally {
    await runningLock?.();
    await releaseLock();
  }
}
export type RestoreOptions = { artifact: string; profile: string; backup: string; hostDirectory?: string; launchAgent?: LaunchAgentAdapter };
export async function restoreRuntime({ artifact, profile, backup, hostDirectory, launchAgent }: RestoreOptions): Promise<{ restored: true; backup: string }> {
  await verifyArtifact(artifact);
  const owner = loadRuntimeModule(artifact, '@slack-terminal/runtime/service-owner', isServiceOwnerModule);
  const { privateProfile, readPrivate, atomicWrite } = loadRuntimeModule(artifact, '@slack-terminal/runtime/descriptor', isDescriptorModule);
  privateProfile(profile);
  profile = await fs.realpath(profile);
  const releaseLock = await owner.acquireProfileLock({ profile });
  let runningLock: (() => Promise<void>) | undefined;
  try {
    if (await owner.statusService({ profile })) throw Error('Cannot restore a running shared runtime');
    runningLock = await owner.acquireProfileLock({ profile, name: 'service-running.lock', timeoutMs: 100 });
    const hostFile = path.join(
      hostDirectory || path.join(os.homedir(), 'Library/Application Support/Google/Chrome/NativeMessagingHosts'),
      'com.nowly.slack_terminal.json',
    );
    const snapshot = readRecovery({ profile, backup, hostFile, readPrivate });
    if (readPrivate(path.join(profile, 'service-install.json')) !== null)
      await (launchAgent || owner.createLaunchAgent()).remove({ profile });
    atomicWrite(path.join(profile, 'runtime-installing.json'), { backup, artifactId: snapshot.artifactId });
    await restoreRecovery(snapshot, { readPrivate, atomicWrite, acquireProfileLock: owner.acquireProfileLock });
    return { restored: true, backup };
  } finally {
    await runningLock?.();
    await releaseLock();
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2),
    value = (key: string): string => {
      const result = args[args.indexOf(key) + 1];
      if (result === undefined) throw Error('Missing value for ' + key);
      return result;
    };
  if (!args.includes('--artifact') || !args.includes('--profile'))
    throw Error(
      'Usage: install.mjs --artifact <absolute-dir> --profile <absolute-dir> [--activate] [--no-register-host] [--restore <absolute-backup>]',
    );
  console.log(
    JSON.stringify(
      args.includes('--restore')
        ? await restoreRuntime({ artifact: value('--artifact'), backup: value('--restore'), profile: value('--profile') })
        : await installRuntime({
            artifact: value('--artifact'),
            profile: value('--profile'),
            activate: args.includes('--activate'),
            registerHost: !args.includes('--no-register-host'),
          }),
    ),
  );
}
