import * as fs from "node:fs";
import * as path from "node:path";
import { errorCode } from "./errors.cjs";
import type { WorkspaceProvider } from "./settings.cjs";

export type ReplyFolderSource = "preference" | "saved" | "managed" | "temporary";
export type ReplyFolder = { path: string; source: ReplyFolderSource };
export type ReplyFolderInput = {
  preference: string | null;
  saved: string | null;
  managedRoot: string;
  temporaryRoot: string;
  provider: WorkspaceProvider;
  workspaceId: string;
};

/** An existing absolute directory the service can read and enter. */
export function usableDirectory(dir: string | null | undefined): dir is string {
  try {
    if (typeof dir !== "string" || !path.isAbsolute(dir) || !fs.statSync(dir).isDirectory()) return false;
    fs.accessSync(dir, fs.constants.R_OK | fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * True only when the path is really gone (ENOENT), so a saved choice may be rewritten. A folder that
 * is merely inaccessible (EACCES/EPERM) or on a volume that is not mounted right now is kept.
 */
export function goneDirectory(dir: string | null | undefined): boolean {
  if (typeof dir !== "string" || !path.isAbsolute(dir)) return false;
  const volume = /^\/Volumes\/[^/]+/.exec(dir)?.[0];
  if (volume && !fs.existsSync(volume)) return false;
  try {
    fs.lstatSync(dir);
    return false;
  } catch (error) {
    return errorCode(error) === "ENOENT";
  }
}

// A folder another user owns, or one others can write to, could hold agent configuration
// (CLAUDE.md, .claude/settings.json hooks) planted for the reply LLM, so it is never used.
function assertPrivate(dir: string, entry: fs.Stats): void {
  if (entry.uid !== process.getuid?.()) throw Error("Workspace path must belong to this user.");
  if ((entry.mode & 0o022) !== 0) throw Error("Workspace path must not be writable by other users.");
  if (!entry.isDirectory()) throw Error("Workspace path must be a directory.");
  fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
}

function privateDirectory(dir: string): void {
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
  }
  const entry = fs.lstatSync(dir);
  if (entry.isSymbolicLink()) throw Error("Workspace path must not be a symbolic link.");
  assertPrivate(dir, entry);
}

/**
 * root/provider/workspaceId, created 0700, owned by this user and never writable by others; the
 * provider and workspace levels are never symbolic links or outside root. followRoot lets the root
 * itself be a symbolic link (the app's own profile folder may have been moved with one); the shared
 * temporary root never is.
 */
export function ownedDirectory(root: string, provider: WorkspaceProvider, workspaceId: string, { followRoot = false }: { followRoot?: boolean } = {}): string {
  if (!path.isAbsolute(root)) throw Error("Workspace root must be an absolute path.");
  if (followRoot) {
    try { fs.mkdirSync(root, { mode: 0o700 }); }
    catch (error) { if (errorCode(error) !== "EEXIST") throw error; }
    assertPrivate(root, fs.statSync(root));
  } else privateDirectory(root);
  const canonicalRoot = fs.realpathSync(root);
  const providerDirectory = path.join(canonicalRoot, provider);
  privateDirectory(providerDirectory);
  const workspaceDirectory = path.join(providerDirectory, workspaceId);
  privateDirectory(workspaceDirectory);
  const canonical = fs.realpathSync(workspaceDirectory);
  const relative = path.relative(canonicalRoot, canonical);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
    throw Error("Workspace path escapes its root.");
  return canonical;
}

/**
 * The folder a reply runs in: the reply preference, then the saved workspace folder, when each
 * still exists; otherwise the app's managed folder, then the temporary folder. A missing or unset
 * folder never stops a reply; it throws only when neither fallback root can be used.
 */
export function resolveReplyFolder(input: ReplyFolderInput): ReplyFolder {
  if (usableDirectory(input.preference)) return { path: fs.realpathSync(input.preference), source: "preference" };
  if (usableDirectory(input.saved)) return { path: fs.realpathSync(input.saved), source: "saved" };
  for (const [root, source] of [[input.managedRoot, "managed"], [input.temporaryRoot, "temporary"]] as const) {
    try {
      return { path: ownedDirectory(root, input.provider, input.workspaceId, { followRoot: source === "managed" }), source };
    } catch {
      // Try the next root.
    }
  }
  throw Object.assign(Error("作業フォルダーを用意できません。アプリ専用フォルダーと一時フォルダーのどちらも使えません。"), { code: "DIRECTORY" });
}
