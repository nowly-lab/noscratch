import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { startExtensionAllowlist } from '../src/extension-allowlist.cjs';
import { allowedExtensionIds, allowedExtensionOrigins } from '../src/extension-origins.cjs';

const temp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'noscratch-allowlist-')));
test('service start syncs the Chrome registration once, then on each change updates registration and bridge, and stops watching', () => {
  const home = temp(), profile = path.join(home, 'profile'), hostDirectory = path.join(home, 'hosts');
  const launcher = path.join(profile, 'bin', 'chrome-native-host');
  fs.mkdirSync(hostDirectory, { recursive: true });
  fs.writeFileSync(path.join(hostDirectory, 'com.nowly.slack_terminal.json'), JSON.stringify({ name: 'com.nowly.slack_terminal', path: launcher, type: 'stdio', allowed_origins: ['chrome-extension://stale/'] }), { mode: 0o600 });
  let changed: ((ids: string[]) => void) | undefined, closed = false;
  const refreshed: string[][] = [];
  const allowlist = startExtensionAllowlist({
    home, profile, hostDirectory,
    refreshBridge: ids => refreshed.push([...ids]),
    watchChrome: ({ onChange }) => { changed = onChange; return { close() { closed = true; } }; },
  });
  const read = () => (JSON.parse(fs.readFileSync(path.join(hostDirectory, 'com.nowly.slack_terminal.json'), 'utf8')) as { allowed_origins: string[] }).allowed_origins;
  assert.deepEqual(read(), allowedExtensionOrigins(home));
  assert.ok(changed, 'watches Chrome');
  fs.writeFileSync(path.join(hostDirectory, 'com.nowly.slack_terminal.json'), JSON.stringify({ name: 'com.nowly.slack_terminal', path: launcher, type: 'stdio', allowed_origins: [] }), { mode: 0o600 });
  changed([]);
  assert.deepEqual(read(), allowedExtensionOrigins(home));
  assert.deepEqual(refreshed, [allowedExtensionIds(home)]);
  allowlist.close();
  assert.equal(closed, true);
});
test('a failing registration write does not stop the service', () => {
  const home = temp();
  assert.doesNotThrow(() => startExtensionAllowlist({ home, profile: path.join(home, 'p'), hostDirectory: path.join(home, 'missing'), refreshBridge: () => { throw Error('bridge down'); }, watchChrome: ({ onChange }) => { onChange([]); return { close() {} }; } }).close());
});
