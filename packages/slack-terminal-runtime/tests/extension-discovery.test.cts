import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { extensionIdForPath } from '../src/extension-id.cjs';
import { chromeUserDataDir, discoverChromeExtensionIds, syncNativeHostOrigins, watchChromeExtensions } from '../src/extension-discovery.cjs';
import { allowedExtensionIds, isAllowedExtensionOrigin, LEGACY_EXTENSION_ID } from '../src/extension-origins.cjs';

const temp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'noscratch-discovery-')));
const UNPACKED = 4, STORE = 1;
type Entry = { id?: string; dir?: string; name?: string; location?: number; missing?: boolean };
// Builds a fake extension folder and returns the settings record Chrome would keep for it.
function extension(home: string, { dir = 'ext', name = 'Noscratch — Local Mac', location = UNPACKED, missing = false, id }: Entry) {
  const folder = path.join(home, 'Downloads', dir, 'Noscratch-Chrome');
  if (!missing) {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'manifest.json'), JSON.stringify({ manifest_version: 3, name, version: '0.6.1' }));
  }
  return { id: id ?? extensionIdForPath(folder), record: { location, path: folder } };
}
function profile(home: string, name: string, file: 'Secure Preferences' | 'Preferences', entries: { id: string; record: object }[]) {
  const dir = path.join(chromeUserDataDir(home), name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file), JSON.stringify({ extensions: { settings: Object.fromEntries(entries.map(e => [e.id, e.record])) } }));
}

test('chrome user data folder is the Google Chrome folder under Application Support', () => {
  assert.equal(chromeUserDataDir('/Users/a'), '/Users/a/Library/Application Support/Google/Chrome');
});
test('finds only unpacked Noscratch extensions whose recorded ID matches the folder', () => {
  const home = temp();
  const ok = extension(home, { dir: 'a' });
  const other = extension(home, { dir: 'b', name: 'Other Tool' });
  const store = extension(home, { dir: 'c', location: STORE });
  const forged = extension(home, { dir: 'd', id: LEGACY_EXTENSION_ID.replace(/^p/, 'o') });
  const gone = extension(home, { dir: 'e', missing: true });
  profile(home, 'Default', 'Secure Preferences', [ok, other, store, forged, gone]);
  assert.deepEqual(discoverChromeExtensionIds({ home }), [ok.id]);
});
test('collects from Default and Profile N, from both preference files, sorted without duplicates', () => {
  const home = temp(), a = extension(home, { dir: 'a' }), b = extension(home, { dir: 'b' });
  profile(home, 'Default', 'Secure Preferences', [a]);
  profile(home, 'Profile 3', 'Preferences', [b, a]);
  assert.deepEqual(discoverChromeExtensionIds({ home }), [a.id, b.id].sort());
});
test('broken preferences or a missing Chrome folder give an empty list', () => {
  const home = temp();
  assert.deepEqual(discoverChromeExtensionIds({ home }), []);
  fs.mkdirSync(path.join(chromeUserDataDir(home), 'Default'), { recursive: true });
  fs.writeFileSync(path.join(chromeUserDataDir(home), 'Default', 'Secure Preferences'), '{broken');
  assert.deepEqual(discoverChromeExtensionIds({ home }), []);
});
test('unchanged preference files are not parsed again', () => {
  const home = temp(), a = extension(home, { dir: 'a' });
  profile(home, 'Default', 'Secure Preferences', [a]);
  let reads = 0;
  const readFile = (file: string) => { reads++; return fs.readFileSync(file, 'utf8'); };
  discoverChromeExtensionIds({ home, readFile });
  const first = reads;
  assert.deepEqual(discoverChromeExtensionIds({ home, readFile }), [a.id]);
  assert.equal(reads, first);
});
test('allowed list adds discovered extensions after the fixed IDs', () => {
  const home = temp(), a = extension(home, { dir: 'a' }), b = extension(home, { dir: 'b', name: 'Other' });
  profile(home, 'Default', 'Secure Preferences', [a, b]);
  const ids = allowedExtensionIds(home);
  assert.equal(ids[0], LEGACY_EXTENSION_ID);
  assert.ok(ids.includes(a.id));
  assert.equal(isAllowedExtensionOrigin(`chrome-extension://${a.id}/`, home), true);
  assert.equal(isAllowedExtensionOrigin(`chrome-extension://${b.id}/`, home), false);
});

const HOST = 'com.nowly.slack_terminal.json';
function host(dir: string, launcherPath: string, origins: string[]) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, HOST), JSON.stringify({ name: 'com.nowly.slack_terminal', description: 'Noscratch local connection', path: launcherPath, type: 'stdio', allowed_origins: origins }), { mode: 0o600 });
}
const readHost = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, HOST), 'utf8')) as Record<string, unknown>;
test('sync rewrites only allowed_origins of our registration, atomically with mode 0600', () => {
  const dir = path.join(temp(), 'NativeMessagingHosts'), launcher = '/x/bin/chrome-native-host';
  host(dir, launcher, ['chrome-extension://a/']);
  assert.equal(syncNativeHostOrigins({ hostDirectory: dir, launcherPath: launcher, origins: ['chrome-extension://a/', 'chrome-extension://b/'] }), 'updated');
  const value = readHost(dir);
  assert.deepEqual(value.allowed_origins, ['chrome-extension://a/', 'chrome-extension://b/']);
  assert.equal(value.path, launcher);
  assert.equal(value.type, 'stdio');
  assert.equal(fs.statSync(path.join(dir, HOST)).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir), [HOST]);
});
test('sync leaves the same list, a foreign registration and a missing file alone', () => {
  const dir = path.join(temp(), 'NativeMessagingHosts'), launcher = '/x/bin/chrome-native-host';
  host(dir, launcher, ['chrome-extension://b/', 'chrome-extension://a/']);
  const before = fs.statSync(path.join(dir, HOST)).mtimeMs;
  assert.equal(syncNativeHostOrigins({ hostDirectory: dir, launcherPath: launcher, origins: ['chrome-extension://a/', 'chrome-extension://b/'] }), 'unchanged');
  assert.equal(fs.statSync(path.join(dir, HOST)).mtimeMs, before);
  assert.equal(syncNativeHostOrigins({ hostDirectory: dir, launcherPath: '/other/launcher', origins: ['chrome-extension://c/'] }), 'skipped');
  assert.deepEqual(readHost(dir).allowed_origins, ['chrome-extension://b/', 'chrome-extension://a/']);
  assert.equal(syncNativeHostOrigins({ hostDirectory: path.join(temp(), 'none'), launcherPath: launcher, origins: [] }), 'skipped');
});
test('watch batches changes into one onChange and stays quiet when the list is the same', async () => {
  const home = temp(), a = extension(home, { dir: 'a' });
  profile(home, 'Default', 'Secure Preferences', []);
  const listeners: (() => void)[] = [];
  const watch = (_dir: string, listener: (filename?: string) => void) => { listeners.push(() => listener('Secure Preferences')); return { close() {}, on() {} }; };
  const calls: string[][] = [];
  const watcher = watchChromeExtensions({ home, onChange: ids => calls.push(ids), watch, debounceMs: 20 });
  assert.ok(listeners.length >= 2, 'watches the user data folder and each profile');
  profile(home, 'Default', 'Secure Preferences', [a]);
  for (const fire of listeners) { fire(); fire(); }
  await new Promise(r => setTimeout(r, 60));
  assert.deepEqual(calls, [[a.id]]);
  for (const fire of listeners) fire();
  await new Promise(r => setTimeout(r, 60));
  assert.equal(calls.length, 1);
  watcher.close();
});

test('discovery rejects a folder later replaced by a symlink, a relative path and a malformed key', () => {
  const home = temp(), ok = extension(home, { dir: 'a' }), swapped = extension(home, { dir: 'b' });
  const real = swapped.record.path, elsewhere = path.join(home, 'elsewhere');
  fs.renameSync(real, elsewhere);
  fs.symlinkSync(elsewhere, real);
  const relative = { id: extensionIdForPath('Downloads/c'), record: { location: UNPACKED, path: 'Downloads/c' } };
  const malformed = { id: 'z'.repeat(32), record: ok.record };
  profile(home, 'Default', 'Secure Preferences', [ok, swapped, relative, malformed]);
  assert.deepEqual(discoverChromeExtensionIds({ home }), [ok.id]);
});
test('watch ignores busy non-preference files, refreshes within the max wait under constant activity, and survives watcher errors', async () => {
  const home = temp(), a = extension(home, { dir: 'a' });
  profile(home, 'Default', 'Secure Preferences', []);
  const listeners = new Map<string, (filename?: string) => void>(), errorHandlers: (() => void)[] = [];
  let closedOnError = 0;
  const watch = (dir: string, listener: (filename?: string) => void) => {
    listeners.set(dir, listener);
    return { close() { closedOnError++; }, on(event: string, handler: () => void) { if (event === 'error') errorHandlers.push(handler); } };
  };
  const calls: string[][] = [];
  const watcher = watchChromeExtensions({ home, onChange: ids => calls.push(ids), watch, debounceMs: 30, maxWaitMs: 80 });
  const profileDir = path.join(chromeUserDataDir(home), 'Default');
  profile(home, 'Default', 'Secure Preferences', [a]);
  listeners.get(profileDir)?.('History-journal');
  await new Promise(r => setTimeout(r, 60));
  assert.deepEqual(calls, [], 'a busy journal file alone does not trigger a refresh');
  const started = Date.now();
  const busy = setInterval(() => listeners.get(profileDir)?.('Secure Preferences'), 10);
  while (!calls.length && Date.now() - started < 500) await new Promise(r => setTimeout(r, 10));
  clearInterval(busy);
  assert.deepEqual(calls, [[a.id]]);
  assert.ok(Date.now() - started < 300, 'max wait bounds the delay under constant events');
  assert.ok(errorHandlers.length >= 1, 'every watcher has an error handler');
  assert.doesNotThrow(() => errorHandlers[0]());
  assert.ok(closedOnError >= 1);
  watcher.close();
});
