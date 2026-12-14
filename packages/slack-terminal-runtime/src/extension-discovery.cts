// Finds the Noscratch extensions a user loaded unpacked into Google Chrome, so the
// allowed list follows the folder they actually chose. A manual ZIP build has no
// manifest key, so Chrome derives its ID from the folder path.
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { extensionIdForPath } from './extension-id.cjs';

/** Chrome's extensions.settings location for "loaded unpacked" (Manifest::Location::kUnpacked). */
const UNPACKED_LOCATION = 4;
const PREFERENCE_FILES = ['Secure Preferences', 'Preferences'];
const PRODUCT_NAME = /^Noscratch/;

export function chromeUserDataDir(home: string): string {
  return path.join(home, 'Library', 'Application Support', 'Google', 'Chrome');
}
type ReadFile = (file: string) => string;
type Discovery = { home: string; userDataDir?: string; readFile?: ReadFile };

// Parsed candidates per preferences file, reused while the file's mtime and size are unchanged.
const parsed = new Map<string, { stamp: string; candidates: { id: string; folder: string }[] }>();
function profileDirs(userDataDir: string): string[] {
  try {
    return fs.readdirSync(userDataDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && (entry.name === 'Default' || /^Profile \d+$/.test(entry.name)))
      .map(entry => path.join(userDataDir, entry.name));
  } catch {
    return [];
  }
}
// Checked on every call (cheap), so a removed or replaced folder stops being allowed at once.
function isNoscratchFolder(folder: string, id: string): boolean {
  try {
    const real = fs.realpathSync.native(folder);
    if (extensionIdForPath(real) !== id) return false;
    const manifest: unknown = JSON.parse(fs.readFileSync(path.join(real, 'manifest.json'), 'utf8'));
    return typeof manifest === 'object' && manifest !== null && 'name' in manifest && typeof manifest.name === 'string' && PRODUCT_NAME.test(manifest.name);
  } catch {
    return false;
  }
}
function candidatesIn(file: string, readFile: ReadFile): { id: string; folder: string }[] {
  let stamp: string;
  try {
    const stat = fs.statSync(file);
    stamp = `${stat.mtimeMs}:${stat.size}`;
  } catch {
    parsed.delete(file);
    return [];
  }
  const cached = parsed.get(file);
  if (cached && cached.stamp === stamp) return cached.candidates;
  const candidates: { id: string; folder: string }[] = [];
  try {
    const value: unknown = JSON.parse(readFile(file));
    const settings = (value as { extensions?: { settings?: unknown } } | null)?.extensions?.settings;
    if (settings && typeof settings === 'object')
      for (const [id, record] of Object.entries(settings)) {
        const entry = record as { location?: unknown; path?: unknown } | null;
        if (/^[a-p]{32}$/.test(id) && entry?.location === UNPACKED_LOCATION && typeof entry.path === 'string' && path.isAbsolute(entry.path))
          candidates.push({ id, folder: entry.path });
      }
  } catch {
    // Unreadable or partially written preferences contribute nothing; the fixed IDs remain.
  }
  parsed.set(file, { stamp, candidates });
  return candidates;
}
export function discoverChromeExtensionIds({ home, userDataDir = chromeUserDataDir(home), readFile = file => fs.readFileSync(file, 'utf8') }: Discovery): string[] {
  const ids = new Set<string>();
  for (const dir of profileDirs(userDataDir))
    for (const name of PREFERENCE_FILES)
      for (const { id, folder } of candidatesIn(path.join(dir, name), readFile)) if (isNoscratchFolder(folder, id)) ids.add(id);
  return [...ids].sort();
}

/** Rewrites allowed_origins of our own Chrome registration only; returns what happened. */
export function syncNativeHostOrigins({ hostDirectory, launcherPath, origins }: { hostDirectory: string; launcherPath: string; origins: readonly string[] }): 'updated' | 'unchanged' | 'skipped' {
  const file = path.join(hostDirectory, 'com.nowly.slack_terminal.json');
  let current: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'skipped';
    current = value as Record<string, unknown>;
  } catch {
    return 'skipped';
  }
  if (current.name !== 'com.nowly.slack_terminal' || current.path !== launcherPath) return 'skipped';
  const existing = Array.isArray(current.allowed_origins) ? current.allowed_origins : [];
  if (existing.length === origins.length && origins.every(origin => existing.includes(origin))) return 'unchanged';
  const temp = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ ...current, allowed_origins: [...origins] }), { mode: 0o600, flag: 'wx' });
  fs.renameSync(temp, file);
  return 'updated';
}

type Watcher = { close(): void; on(event: 'error', handler: () => void): unknown };
type Watch = (dir: string, listener: (filename?: string) => void) => Watcher;
const fsWatch: Watch = (dir, listener) => fs.watch(dir, { persistent: false }, (_event, filename) => listener(typeof filename === 'string' ? filename : undefined));
/**
 * Watches Chrome's user data folder and its profiles; calls onChange when the discovered list changes.
 * Inside a profile only the preference files count (journals change constantly); a burst is batched
 * by debounceMs, and maxWaitMs bounds the delay under constant activity.
 */
export function watchChromeExtensions({ home, onChange, watch = fsWatch, debounceMs = 1000, maxWaitMs = 3000, userDataDir = chromeUserDataDir(home) }: { home: string; onChange: (ids: string[]) => void; watch?: Watch; debounceMs?: number; maxWaitMs?: number; userDataDir?: string }): { close(): void } {
  const watchers = new Map<string, Watcher>();
  let last = discoverChromeExtensionIds({ home, userDataDir }).join(','), timer: NodeJS.Timeout | undefined, firstPending = 0, closed = false;
  const add = (dir: string, relevant: (filename?: string) => boolean) => {
    if (watchers.has(dir)) return;
    try {
      const watcher = watch(dir, filename => { if (relevant(filename)) schedule(); });
      // A failed watcher (for example too many open files) must never take the service down;
      // the next refresh adds it again.
      watcher.on('error', () => {
        watcher.close();
        watchers.delete(dir);
      });
      watchers.set(dir, watcher);
    } catch {
      // A folder that cannot be watched is picked up on the next change of its parent.
    }
  };
  const isPreference = (filename?: string) => filename === undefined || PREFERENCE_FILES.includes(filename);
  const watchProfiles = () => { for (const dir of profileDirs(userDataDir)) add(dir, isPreference); };
  const refresh = () => {
    timer = undefined;
    firstPending = 0;
    if (closed) return;
    add(userDataDir, () => true);
    watchProfiles();
    const ids = discoverChromeExtensionIds({ home, userDataDir });
    if (ids.join(',') === last) return;
    last = ids.join(',');
    onChange(ids);
  };
  function schedule() {
    if (closed) return;
    const now = Date.now();
    if (!firstPending) firstPending = now;
    if (timer) clearTimeout(timer);
    timer = setTimeout(refresh, Math.max(0, Math.min(debounceMs, firstPending + maxWaitMs - now)));
  }
  add(userDataDir, () => true);
  watchProfiles();
  return {
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      for (const watcher of watchers.values()) watcher.close();
      watchers.clear();
    },
  };
}
