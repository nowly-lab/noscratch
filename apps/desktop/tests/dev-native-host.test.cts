import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { z } from 'zod';
import { callable, importFile, shape } from './helpers/typed-loaders-a.cjs';
// dev-native-host.mts is ESM tooling run by Node type stripping; only the members used are checked.
const Module = z.object({ claimNativeHost: callable, releaseNativeHost: callable });
const Claimed = z.object({ launcherPath: z.string(), previous: z.boolean() });
const Released = z.enum(['restored', 'removed', 'foreign']);
const load = async () => shape(Module, await importFile(path.resolve(__dirname, '../dev-native-host.mts')));

const ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/';
const MANIFEST = 'com.nowly.slack_terminal.json';
const roots: string[] = [];
process.on('exit', () => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'noscratch-dev-host-')));
  roots.push(root);
  const hostDirectory = path.join(root, 'NativeMessagingHosts');
  const profile = path.join(root, 'checkout/.dwarf/terminal/profile');
  fs.mkdirSync(profile, { recursive: true });
  return { hostDirectory, profile, root: path.join(root, 'checkout'), nodePath: process.execPath };
}
const readJson = (file: string): unknown => JSON.parse(fs.readFileSync(file, 'utf8'));
const Registration = z.object({ name: z.string(), path: z.string(), type: z.string(), allowed_origins: z.array(z.string()) });
const installed = { name: 'com.nowly.slack_terminal', description: 'Noscratch local connection', path: '/Users/x/Library/Application Support/Slack Terminal/bin/chrome-native-host', type: 'stdio', allowed_origins: ['chrome-extension://pjkdpflanamfnnagnjidmjgnlmflhpgn/'] };
function writeInstalled(hostDirectory: string): void {
  fs.mkdirSync(hostDirectory, { recursive: true });
  fs.writeFileSync(path.join(hostDirectory, MANIFEST), JSON.stringify(installed));
}

test('claim points the registration at the checkout launcher and keeps the previous one', async () => {
  const { claimNativeHost } = await load();
  const f = fixture();
  writeInstalled(f.hostDirectory);
  const claimed = shape(Claimed, claimNativeHost(f, [ORIGIN]));
  assert.equal(claimed.launcherPath, path.join(f.profile, 'bin/chrome-native-host'));
  assert.equal(claimed.previous, true);
  const registration = shape(Registration, readJson(path.join(f.hostDirectory, MANIFEST)));
  assert.equal(registration.name, 'com.nowly.slack_terminal');
  assert.equal(registration.path, claimed.launcherPath);
  assert.equal(registration.type, 'stdio');
  assert.deepEqual(registration.allowed_origins, [ORIGIN]);
  assert.equal(fs.statSync(path.join(f.hostDirectory, MANIFEST)).mode & 0o777, 0o600);
  assert.deepEqual(readJson(path.join(f.profile, 'native-host-previous.json')), installed);
  assert.equal(fs.statSync(claimed.launcherPath).mode & 0o111, 0o111);
  const launcher = fs.readFileSync(claimed.launcherPath, 'utf8');
  assert.match(launcher, /^#!\/bin\/sh\n/);
  assert.match(launcher, /NOSCRATCH_OFFLINE=1/);
  assert.match(launcher, /unset NOSCRATCH_POSTHOG_TOKEN/);
  assert.ok(launcher.includes(`exec '${process.execPath}' '${path.join(f.profile, 'bin/native-host.cjs')}' "$@"`));
  const script = fs.readFileSync(path.join(f.profile, 'bin/native-host.cjs'), 'utf8');
  assert.ok(script.includes(JSON.stringify(path.join(f.root, 'packages/slack-terminal-runtime/src/native-host.cjs'))));
  assert.ok(script.includes(JSON.stringify(f.profile)));
});

test('a second claim keeps the first saved registration', async () => {
  const { claimNativeHost } = await load();
  const f = fixture();
  writeInstalled(f.hostDirectory);
  claimNativeHost(f, [ORIGIN]);
  const again = shape(Claimed, claimNativeHost(f, [ORIGIN]));
  assert.equal(again.previous, true);
  assert.deepEqual(readJson(path.join(f.profile, 'native-host-previous.json')), installed);
});

test('release restores the saved registration', async () => {
  const { claimNativeHost, releaseNativeHost } = await load();
  const f = fixture();
  writeInstalled(f.hostDirectory);
  claimNativeHost(f, [ORIGIN]);
  assert.equal(shape(Released, releaseNativeHost(f)), 'restored');
  assert.deepEqual(readJson(path.join(f.hostDirectory, MANIFEST)), installed);
  assert.equal(fs.existsSync(path.join(f.profile, 'native-host-previous.json')), false);
});

test('release removes the registration when there was none before', async () => {
  const { claimNativeHost, releaseNativeHost } = await load();
  const f = fixture();
  const claimed = shape(Claimed, claimNativeHost(f, [ORIGIN]));
  assert.equal(claimed.previous, false);
  assert.equal(shape(Released, releaseNativeHost(f)), 'removed');
  assert.equal(fs.existsSync(path.join(f.hostDirectory, MANIFEST)), false);
});

test('release leaves a registration that another app took over', async () => {
  const { claimNativeHost, releaseNativeHost } = await load();
  const f = fixture();
  claimNativeHost(f, [ORIGIN]);
  writeInstalled(f.hostDirectory);
  assert.equal(shape(Released, releaseNativeHost(f)), 'foreign');
  assert.deepEqual(readJson(path.join(f.hostDirectory, MANIFEST)), installed);
});

function second(f: ReturnType<typeof fixture>) {
  const profile = path.join(path.dirname(f.root), 'other/.dwarf/terminal/profile');
  fs.mkdirSync(profile, { recursive: true });
  return { ...f, profile, root: path.join(path.dirname(f.root), 'other') };
}

test('two checkouts in either order hand the installed registration back', async () => {
  const { claimNativeHost, releaseNativeHost } = await load();
  for (const firstOut of [true, false]) {
    const a = fixture();
    const b = second(a);
    writeInstalled(a.hostDirectory);
    claimNativeHost(a, [ORIGIN]);
    claimNativeHost(b, [ORIGIN]);
    assert.deepEqual(readJson(path.join(b.profile, 'native-host-previous.json')), installed);
    const [early, late] = firstOut ? [a, b] : [b, a];
    releaseNativeHost(early);
    releaseNativeHost(late);
    assert.deepEqual(readJson(path.join(a.hostDirectory, MANIFEST)), installed, `first out: ${firstOut ? 'a' : 'b'}`);
  }
});

test('a claim saves the current registration of another app over an older saved one', async () => {
  const { claimNativeHost, releaseNativeHost } = await load();
  const f = fixture();
  fs.writeFileSync(path.join(f.profile, 'native-host-previous.json'), JSON.stringify({ ...installed, path: '/old/chrome-native-host' }));
  writeInstalled(f.hostDirectory);
  claimNativeHost(f, [ORIGIN]);
  assert.equal(shape(Released, releaseNativeHost(f)), 'restored');
  assert.deepEqual(readJson(path.join(f.hostDirectory, MANIFEST)), installed);
});

test('a claim after a crash keeps the saved registration', async () => {
  const { claimNativeHost, releaseNativeHost } = await load();
  const f = fixture();
  writeInstalled(f.hostDirectory);
  claimNativeHost(f, [ORIGIN]);
  claimNativeHost(f, [ORIGIN]);
  assert.equal(shape(Released, releaseNativeHost(f)), 'restored');
  assert.deepEqual(readJson(path.join(f.hostDirectory, MANIFEST)), installed);
});

test('the native host script reports nothing and names no config file', async () => {
  const { claimNativeHost } = await load();
  const f = fixture();
  claimNativeHost(f, [ORIGIN]);
  assert.doesNotMatch(fs.readFileSync(path.join(f.profile, 'bin/native-host.cjs'), 'utf8'), /observability/);
});
