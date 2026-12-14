import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { errorCode, field } from './build.mts';

export type FileState = { content: string; mode: number } | null;
export type RecoverySnapshot = {
  version: 1;
  profile: string;
  backup: string;
  hostFile: string | null;
  artifactId: string;
  activationId: string;
  before: Record<string, FileState>;
  expected: Record<string, FileState>;
  currentBefore: string | null;
  currentExpected: string | null;
  settingsChanged: boolean;
};
export type ReadPrivate = (file: string) => string | null;
export type AtomicWrite = (file: string, value: unknown) => void;
export type AcquireProfileLock = (options: { profile: string; name?: string; timeoutMs?: number }) => Promise<() => Promise<void>>;
export type SettingsMigration = { before: string; after: string; backupBefore: string | null };

export const runtimeFiles = [
  'service-install.json',
  'service-update.json',
  'browser-bridge-install.json',
  'opentabs-install.json',
  'runtime-active.json',
  'workspace-folders.json',
  'workspace-folders.json.v1.bak',
  'bin/launcher.cjs',
  'bin/native-host.cjs',
  'bin/slack-terminal',
  'bin/chrome-native-host',
];
const settingsFiles = ['workspace-folders.json', 'workspace-folders.json.v1.bak'] as const;
function fileState(file: string, readPrivate: ReadPrivate): FileState {
  const content = readPrivate(file);
  return content === null ? null : { content, mode: fs.statSync(file).mode & 0o777 };
}
function currentLink(profile: string): string | null {
  const file = path.join(profile, 'runtime/current');
  try {
    if (!fs.lstatSync(file).isSymbolicLink()) throw Error('Unsafe runtime current pointer');
    const link = fs.readlinkSync(file),
      resolved = path.resolve(path.dirname(file), link);
    if (!resolved.startsWith(path.join(profile, 'runtime/versions') + path.sep))
      throw Error('Foreign runtime current pointer');
    return link;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}
const nullableString = (value: unknown): value is string | null => value === null || typeof value === 'string';
function isFileState(value: unknown): value is FileState {
  return value === null || (typeof field(value, 'content') === 'string' && typeof field(value, 'mode') === 'number');
}
function isStateRecord(value: unknown): value is Record<string, FileState> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.values(value).every(isFileState);
}
function isSnapshot(value: unknown): value is RecoverySnapshot {
  const artifactId = field(value, 'artifactId'),
    activationId = field(value, 'activationId');
  return (
    field(value, 'version') === 1 &&
    typeof field(value, 'profile') === 'string' &&
    typeof field(value, 'backup') === 'string' &&
    nullableString(field(value, 'hostFile')) &&
    typeof artifactId === 'string' &&
    typeof activationId === 'string' &&
    isStateRecord(field(value, 'before')) &&
    isStateRecord(field(value, 'expected')) &&
    nullableString(field(value, 'currentBefore')) &&
    nullableString(field(value, 'currentExpected')) &&
    typeof field(value, 'settingsChanged') === 'boolean'
  );
}
export function saveRecovery(snapshot: RecoverySnapshot, atomicWrite: AtomicWrite): void {
  atomicWrite(path.join(snapshot.backup, 'recovery.json'), snapshot);
}
export function captureRecovery({
  profile,
  backup,
  hostFile,
  artifactId,
  readPrivate,
  atomicWrite,
}: {
  profile: string;
  backup: string;
  hostFile: string | null;
  artifactId: string;
  readPrivate: ReadPrivate;
  atomicWrite: AtomicWrite;
}): RecoverySnapshot {
  const before = Object.fromEntries(runtimeFiles.map(name => [name, fileState(path.join(profile, name), readPrivate)]));
  if (hostFile) before.nativeHost = fileState(hostFile, readPrivate);
  const snapshot: RecoverySnapshot = {
    version: 1,
    profile,
    backup,
    hostFile,
    artifactId,
    activationId: randomUUID(),
    before,
    expected: {},
    currentBefore: currentLink(profile),
    currentExpected: null,
    settingsChanged: false,
  };
  saveRecovery(snapshot, atomicWrite);
  return snapshot;
}
export function planRecoveryFile(
  snapshot: RecoverySnapshot,
  key: string,
  content: unknown,
  mode: number,
  atomicWrite: AtomicWrite,
): void {
  snapshot.expected[key] = content === null ? null : { content: typeof content === 'string' ? content : JSON.stringify(content), mode };
  saveRecovery(snapshot, atomicWrite);
}
export function recordSettingsMigration(
  snapshot: RecoverySnapshot,
  readPrivate: ReadPrivate,
  atomicWrite: AtomicWrite,
  { before, after, backupBefore }: SettingsMigration,
): void {
  // Called synchronously under createSettings' own settings.lock, before its writes.
  for (const name of settingsFiles) snapshot.before[name] = fileState(path.join(snapshot.profile, name), readPrivate);
  const backupState = snapshot.before['workspace-folders.json.v1.bak'];
  if (backupBefore !== null && !backupState) throw Error('Recovery snapshot lacks the settings backup it migrates');
  snapshot.expected['workspace-folders.json'] = { content: after, mode: 0o600 };
  snapshot.expected['workspace-folders.json.v1.bak'] = {
    content: backupBefore ?? before,
    mode: backupBefore === null || !backupState ? 0o600 : backupState.mode,
  };
  snapshot.settingsChanged = true;
  saveRecovery(snapshot, atomicWrite);
}
function parseRecord(raw: string | null): unknown {
  if (raw === null) return null;
  const value: unknown = JSON.parse(raw);
  return value;
}
export function readRecovery({
  profile,
  backup,
  hostFile,
  readPrivate,
}: {
  profile: string;
  backup: string;
  hostFile: string;
  readPrivate: ReadPrivate;
}): RecoverySnapshot {
  const owned = path.join(fs.realpathSync(profile), 'runtime-backups') + path.sep;
  if (!path.isAbsolute(backup) || !fs.realpathSync(backup).startsWith(owned)) throw Error('Foreign runtime backup');
  const snapshot = parseRecord(readPrivate(path.join(backup, 'recovery.json')));
  if (
    !isSnapshot(snapshot) ||
    snapshot.profile !== profile ||
    snapshot.backup !== backup ||
    (snapshot.hostFile !== null && snapshot.hostFile !== hostFile) ||
    !/^[a-f0-9]{64}$/.test(snapshot.artifactId) ||
    !/^[a-z0-9-]+$/.test(snapshot.activationId)
  )
    throw Error('Invalid recovery snapshot');
  const keys = Object.keys(snapshot.before);
  // Version-one backups predate the independent bridge metadata.
  const optionalLegacyFiles = ['browser-bridge-install.json', 'service-update.json'];
  const expectedFiles = runtimeFiles.filter(name => !optionalLegacyFiles.includes(name) || Object.hasOwn(snapshot.before, name));
  if (
    keys.length !== expectedFiles.length + (snapshot.hostFile ? 1 : 0) ||
    keys.some(key => !runtimeFiles.includes(key) && key !== 'nativeHost')
  )
    throw Error('Invalid recovery targets');
  const markerRaw = readPrivate(path.join(profile, 'runtime-installing.json'));
  const activeRaw = readPrivate(path.join(profile, 'runtime-active.json'));
  if (
    markerRaw
      ? field(parseRecord(markerRaw), 'backup') !== backup
      : !activeRaw || field(parseRecord(activeRaw), 'activationId') !== snapshot.activationId
  )
    throw Error('Recovery snapshot is not the active installation transaction');
  return snapshot;
}
export async function restoreRecovery(
  snapshot: RecoverySnapshot,
  { readPrivate, atomicWrite, acquireProfileLock }: { readPrivate: ReadPrivate; atomicWrite: AtomicWrite; acquireProfileLock: AcquireProfileLock },
): Promise<void> {
  const { profile } = snapshot;
  const target = (key: string): string => {
    if (key !== 'nativeHost') return path.join(profile, key);
    if (snapshot.hostFile === null) throw Error('Invalid recovery targets');
    return snapshot.hostFile;
  };
  const expectedState = (key: string): FileState | undefined => snapshot.expected[key];
  const equal = (a: FileState | undefined, b: FileState | undefined) =>
    (a === null && b === null) || Boolean(a && b && a.content === b.content);
  const isSettingsFile = (key: string) => key === settingsFiles[0] || key === settingsFiles[1];
  // Validate every non-settings before-image before restoring anything. A foreign
  // concurrent replacement is never overwritten by a stale recovery record.
  for (const [key, before] of Object.entries(snapshot.before)) {
    if (isSettingsFile(key)) continue;
    const current = fileState(target(key), readPrivate),
      expected = expectedState(key);
    if (!equal(current, before) && !equal(current, expected)) throw Error('Recovery refused changed file: ' + key);
  }
  const current = currentLink(profile);
  if (current !== snapshot.currentBefore && current !== snapshot.currentExpected)
    throw Error('Recovery refused changed runtime pointer');
  const restore = (key: string, before: FileState | undefined) => {
    const file = target(key);
    if (!before) {
      try {
        fs.unlinkSync(file);
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error;
      }
    } else {
      atomicWrite(file, before.content);
      fs.chmodSync(file, before.mode);
    }
  };
  // The independent workspace writer uses this same lock. A successful write
  // after migration wins; do not roll its newer value or migration backup back.
  if (snapshot.settingsChanged) {
    const release = await acquireProfileLock({ profile, name: 'settings.lock', timeoutMs: 100 });
    try {
      const workspace = fileState(path.join(profile, settingsFiles[0]), readPrivate);
      if (
        equal(workspace, expectedState(settingsFiles[0])) ||
        equal(workspace, snapshot.before[settingsFiles[0]])
      ) {
        for (const name of settingsFiles) {
          const current = fileState(path.join(profile, name), readPrivate);
          if (!equal(current, expectedState(name)) && !equal(current, snapshot.before[name]))
            throw Error('Recovery refused changed settings backup');
        }
        for (const name of settingsFiles) restore(name, snapshot.before[name]);
      }
    } finally {
      await release();
    }
  }
  for (const [key, before] of Object.entries(snapshot.before)) if (!isSettingsFile(key)) restore(key, before);
  const link = path.join(profile, 'runtime/current');
  if (snapshot.currentBefore === null) {
    try {
      fs.unlinkSync(link);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
  } else {
    const temporary = link + '.restore-' + randomUUID();
    fs.symlinkSync(snapshot.currentBefore, temporary);
    fs.renameSync(temporary, link);
  }
  // Only the final successfully restored transaction clears startup suppression.
  try {
    fs.unlinkSync(path.join(profile, 'runtime-installing.json'));
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
}
