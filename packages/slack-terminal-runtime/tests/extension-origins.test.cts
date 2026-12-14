import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  CHROME_WEB_STORE_EXTENSION_ID,
  LEGACY_EXTENSION_ID,
  allowedExtensionIds,
  allowedExtensionOrigins,
  extensionIdForPath,
  isAllowedExtensionOrigin,
  unpackedExtensionPath,
} from '../src/extension-origins.cjs';
const temp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'noscratch-origins-')));
test('path-derived ID matches Chromium GenerateIdForPath (independent Python vector)', () => {
  // python3: sha256(b'/Users/example/Noscratch/Noscratch-Chrome').hexdigest()[:32] mapped 0-f -> a-p
  assert.equal(extensionIdForPath('/Users/example/Noscratch/Noscratch-Chrome'), 'bplmfnnkmkkklphgamoffmnnkgnghmim');
  assert.match(extensionIdForPath('/x'), /^[a-p]{32}$/);
});
test('canonical unpacked folder resolves the real home path like Chrome MakeAbsoluteFilePath', () => {
  const real = temp(), link = path.join(temp(), 'home-link');
  fs.symlinkSync(real, link);
  assert.equal(unpackedExtensionPath(link), path.join(real, 'Noscratch', 'Noscratch-Chrome'));
  assert.equal(unpackedExtensionPath(path.join(real, 'missing')), path.join(real, 'missing', 'Noscratch', 'Noscratch-Chrome'));
});
test('existing canonical folder resolves like Chrome realpath(3): symlinks and on-disk letter case', t => {
  const home = temp(), target = temp();
  fs.mkdirSync(path.join(target, 'Noscratch-Chrome'));
  fs.symlinkSync(target, path.join(home, 'Noscratch'));
  assert.equal(unpackedExtensionPath(home), path.join(target, 'Noscratch-Chrome'));
  const lower = temp();
  fs.mkdirSync(path.join(lower, 'noscratch', 'noscratch-chrome'), { recursive: true });
  if (!fs.existsSync(path.join(lower, 'Noscratch', 'Noscratch-Chrome'))) return t.skip('case-sensitive filesystem');
  assert.equal(unpackedExtensionPath(lower), path.join(lower, 'noscratch', 'noscratch-chrome'));
});
test('allowed list keeps the legacy ID, the Chrome Web Store ID and the canonical unpacked ID', () => {
  const home = temp(), ids = allowedExtensionIds(home);
  assert.equal(LEGACY_EXTENSION_ID, 'pjkdpflanamfnnagnjidmjgnlmflhpgn');
  assert.equal(CHROME_WEB_STORE_EXTENSION_ID, 'aegmikojilonbnbfahefjbgjeiofnimc');
  assert.deepEqual(ids, [LEGACY_EXTENSION_ID, 'aegmikojilonbnbfahefjbgjeiofnimc', extensionIdForPath(path.join(home, 'Noscratch', 'Noscratch-Chrome'))]);
  assert.equal(isAllowedExtensionOrigin('chrome-extension://aegmikojilonbnbfahefjbgjeiofnimc/', home), true);
  assert.deepEqual(allowedExtensionOrigins(home), ids.map(id => `chrome-extension://${id}/`));
});
test('origin check accepts allowed IDs with or without the trailing slash and rejects others', () => {
  const home = temp(), canonical = extensionIdForPath(path.join(home, 'Noscratch', 'Noscratch-Chrome'));
  for (const origin of [`chrome-extension://${LEGACY_EXTENSION_ID}`, `chrome-extension://${LEGACY_EXTENSION_ID}/`, `chrome-extension://${canonical}`, `chrome-extension://${canonical}/`])
    assert.equal(isAllowedExtensionOrigin(origin, home), true, origin);
  for (const origin of [undefined, '', 'chrome-extension://' + 'a'.repeat(32), `chrome-extension://${canonical}//`, `https://${canonical}`, `chrome-extension://${canonical}/x`])
    assert.equal(isAllowedExtensionOrigin(origin, home), false, String(origin));
});
test('fixed origins are the legacy, Chrome Web Store and canonical-folder IDs only', async () => {
  const { fixedExtensionOrigins } = await import('../src/extension-origins.cjs');
  const home = temp();
  assert.deepEqual(fixedExtensionOrigins(home), allowedExtensionOrigins(home));
  assert.equal(fixedExtensionOrigins(home).length, 3);
});
