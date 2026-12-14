// Keeps every consumer of the allowed extension list current while the service runs:
// Chrome's native messaging registration and the browser bridge's private descriptor.
// The service WebSocket and the native host compute the list on each check.
import * as path from 'node:path';
import { chromeUserDataDir, syncNativeHostOrigins, watchChromeExtensions } from './extension-discovery.cjs';
import { allowedExtensionIds, allowedExtensionOrigins } from './extension-origins.cjs';

type WatchChrome = (options: { home: string; onChange: (ids: string[]) => void }) => { close(): void };
export type ExtensionAllowlistOptions = {
  home: string;
  profile: string;
  hostDirectory?: string;
  refreshBridge: (ids: readonly string[]) => void;
  watchChrome?: WatchChrome;
  onError?: (error: unknown) => void;
};
export function startExtensionAllowlist({ home, profile, hostDirectory = path.join(chromeUserDataDir(home), 'NativeMessagingHosts'), refreshBridge, watchChrome = watchChromeExtensions, onError = () => {} }: ExtensionAllowlistOptions): { close(): void } {
  const launcherPath = path.join(profile, 'bin', 'chrome-native-host');
  const syncRegistration = () => {
    try {
      syncNativeHostOrigins({ hostDirectory, launcherPath, origins: allowedExtensionOrigins(home) });
    } catch (error) {
      onError(error);
    }
  };
  syncRegistration();
  return watchChrome({
    home,
    onChange: () => {
      syncRegistration();
      try {
        refreshBridge(allowedExtensionIds(home));
      } catch (error) {
        onError(error);
      }
    },
  });
}
