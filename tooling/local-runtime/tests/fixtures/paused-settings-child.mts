// Run by the artifact's bundled Node: holds settings.lock (from an installer, a
// recovery or a plain settings writer) and pauses forever so the test can kill it.
// argv: <artifact> <profile> <host-directory> install|restore|writer
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { get } from '../helpers.mts';
type Migration = { before: string; after: string; backupBefore: string | null };
type SettingsOptions = { profile: string; onMigration?: (change: Migration) => void };
type SettingsModule = { createSettings(options: SettingsOptions): unknown };
type AtomicWrite = (file: string, ...args: unknown[]) => unknown;
type InstallerModule = {
  installRuntime(options: Record<string, unknown>): Promise<unknown>;
  restoreRuntime(options: Record<string, unknown>): Promise<unknown>;
};
const isSettingsModule = (value: unknown): value is SettingsModule => typeof get(value, 'createSettings') === 'function';
const isAtomicWrite = (value: unknown): value is AtomicWrite => typeof value === 'function';
const isInstallerModule = (value: unknown): value is InstallerModule =>
  typeof get(value, 'installRuntime') === 'function' && typeof get(value, 'restoreRuntime') === 'function';
const [artifact, profile, hosts, mode] = process.argv.slice(2);
if (artifact === undefined || profile === undefined || hosts === undefined) throw Error('artifact, profile and hosts required');
const req = createRequire(path.join(artifact, 'package.json'));
const settings: unknown = req('@slack-terminal/runtime/settings');
if (!isSettingsModule(settings)) throw Error('Unsupported settings module');
const pause = () => {
  process.stdout.write('settings-locked\n');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
};
const installer = async (): Promise<InstallerModule> => {
  const loaded: unknown = await import(pathToFileURL(path.join(artifact, 'install.mjs')).href);
  if (!isInstallerModule(loaded)) throw Error('Unsupported installer');
  return loaded;
};
const fail = (e: unknown) => {
  console.error(e);
  process.exitCode = 1;
};
if (mode === 'install') {
  const original = settings.createSettings;
  Reflect.set(settings, 'createSettings', (options: SettingsOptions) =>
    original({ ...options, onMigration: change => { options.onMigration?.(change); pause(); } }),
  );
  installer()
    .then(({ installRuntime }) =>
      installRuntime({ artifact, profile, hostDirectory: hosts, activate: true, healthCheck: async () => {}, doctor: async () => ({ ok: true, codexPath: '/bin/sh' }), launchAgent: { remove: async () => {} } }),
    )
    .catch(fail);
} else if (mode === 'restore') {
  const descriptor: unknown = req('@slack-terminal/runtime/descriptor');
  const original = get(descriptor, 'atomicWrite');
  if (typeof descriptor !== 'object' || descriptor === null || !isAtomicWrite(original)) throw Error('Unsupported descriptor module');
  Reflect.set(descriptor, 'atomicWrite', (file: string, ...args: unknown[]) => {
    const result = original(file, ...args);
    if (file === path.join(profile, 'workspace-folders.json')) pause();
    return result;
  });
  const marker: unknown = JSON.parse(fs.readFileSync(path.join(profile, 'runtime-installing.json'), 'utf8'));
  installer()
    .then(({ restoreRuntime }) => restoreRuntime({ artifact, profile, backup: get(marker, 'backup'), hostDirectory: hosts, launchAgent: { remove: async () => {} } }))
    .catch(fail);
} else settings.createSettings({ profile, onMigration: pause });
