// Single source of truth for the Chrome extension IDs allowed to reach the
// local runtime (native host allowed_origins, service and bridge WebSocket
// Origin checks). Node-only: the browser bundle uses extension-identity.
// Public product identity; never an authentication credential.
import { extensionIdForPath } from './extension-id.cjs';
import { discoverChromeExtensionIds } from './extension-discovery.cjs';
export { extensionIdForPath };
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
/** ID of manual-ZIP builds up to 0.5.19, which pinned it with manifest.key. Kept so installed copies keep connecting until users reload from the canonical folder. */
export const LEGACY_EXTENSION_ID = 'pjkdpflanamfnnagnjidmjgnlmflhpgn';
/** Chrome Web Store item ID, assigned by the store dashboard (2026-11-09). */
export const CHROME_WEB_STORE_EXTENSION_ID: string | null = 'aegmikojilonbnbfahefjbgjeiofnimc';
/** Canonical unpacked folder relative to the user's home: ~/Noscratch/Noscratch-Chrome. */
export const UNPACKED_EXTENSION_FOLDER: readonly string[] = ['Noscratch', 'Noscratch-Chrome'];
// Chrome resolves the selected folder with MakeAbsoluteFilePath, i.e. realpath(3), which
// follows symlinks and returns the on-disk letter case. Mirror it with the native realpath:
// the whole folder when it exists, otherwise the home folder plus the canonical names.
function nativeRealpath(target: string): string | null {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return null;
  }
}
export function unpackedExtensionPath(home: string = os.homedir()): string {
  return (
    nativeRealpath(path.join(home, ...UNPACKED_EXTENSION_FOLDER)) ??
    path.join(nativeRealpath(home) ?? path.resolve(home), ...UNPACKED_EXTENSION_FOLDER)
  );
}
/** The IDs allowed regardless of Chrome discovery: legacy keyed build, Chrome Web Store and the canonical folder. */
export function fixedExtensionOrigins(home: string = os.homedir()): string[] {
  const ids = [LEGACY_EXTENSION_ID];
  if (CHROME_WEB_STORE_EXTENSION_ID) ids.push(CHROME_WEB_STORE_EXTENSION_ID);
  ids.push(extensionIdForPath(unpackedExtensionPath(home)));
  return [...new Set(ids)].map(id => `chrome-extension://${id}/`);
}
export function allowedExtensionIds(home: string = os.homedir()): string[] {
  const ids = [LEGACY_EXTENSION_ID];
  if (CHROME_WEB_STORE_EXTENSION_ID) ids.push(CHROME_WEB_STORE_EXTENSION_ID);
  ids.push(extensionIdForPath(unpackedExtensionPath(home)));
  // Unpacked Noscratch extensions found in Chrome's profiles, wherever the user loaded them from.
  ids.push(...discoverChromeExtensionIds({ home }));
  return [...new Set(ids)];
}
/** Native Messaging allowed_origins form (trailing slash). */
export function allowedExtensionOrigins(home: string = os.homedir()): string[] {
  return allowedExtensionIds(home).map(id => `chrome-extension://${id}/`);
}
/** Accepts the WebSocket Origin form and the native-host argument form (trailing slash). */
export function isAllowedExtensionOrigin(origin: string | undefined, home: string = os.homedir()): boolean {
  const match = /^chrome-extension:\/\/([a-p]{32})\/?$/.exec(origin ?? '');
  return !!match && allowedExtensionIds(home).includes(match[1] ?? '');
}
