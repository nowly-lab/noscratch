import * as nodeFs from "node:fs";
import * as path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  privateProfile,
  readPrivate,
  atomicWrite,
  failure,
  type FileSystem,
} from "./descriptor.cjs";
import { errorCode, errorMessage } from "./errors.cjs";
const key = z.string().regex(/^[A-Z][A-Z0-9]{1,63}$/);
const folder = z.strictObject({
  name: z.string().max(200),
  path: z.string().refine(path.isAbsolute),
  provider: z.enum(["slack", "chatwork", "gmail", "x", "teams"]),
});
const Old = z.strictObject({
  version: z.literal(1),
  folders: z.record(key, folder.omit({ provider: true })),
});
const Stored = z.strictObject({
  version: z.literal(2),
  folders: z.record(key, folder),
});
export type WorkspaceProvider = "slack" | "chatwork" | "gmail" | "x" | "teams";
export type WorkspaceEntry = z.infer<typeof folder>;
type StoredFolders = z.infer<typeof Stored>;
const LockOwner = z.looseObject({ token: z.unknown().optional() });
export const providerFor = (workspaceId: string): WorkspaceProvider =>
  /^CW\d+$/.test(workspaceId)
    ? "chatwork"
    : /^GM[A-F0-9]{24}$/.test(workspaceId)
      ? "gmail"
      : /^XA[A-F0-9]{24}$/.test(workspaceId)
        ? "x"
        : /^TM[A-F0-9]{24}$/.test(workspaceId)
          ? "teams"
          : "slack";
export type SettingsMigration = { before: string; after: string; backupBefore: string | null };
export type Settings = {
  getWorkspace(workspaceId: string, provider?: WorkspaceProvider): WorkspaceEntry | null;
  setWorkspace(workspaceId: string, entry: WorkspaceEntry): WorkspaceEntry;
};
export function createSettings({ profile, fs = nodeFs, onMigration }: { profile: string; fs?: FileSystem; onMigration?: (change: SettingsMigration) => void }): Settings {
  privateProfile(profile, fs);
  const file = path.join(profile, "workspace-folders.json");
  function withLock<T>(run: () => T): T {
    const lock = path.join(profile, "settings.lock"), token = randomUUID();
    try {
      fs.mkdirSync(lock, { mode: 0o700 });
    } catch (error) {
      if (errorCode(error) === "EEXIST")
        throw failure("SETTINGS_BUSY", "Workspace settings are being updated");
      throw error;
    }
    function release(allowMissingOwner = false) {
      // Use the same owner/reclaim protocol as acquireProfileLock. Recovery can
      // reclaim only a provably dead PID, while live writers release their own
      // token under the exclusive reclaim marker (never a replacement lock).
      const reclaim = path.join(lock, "reclaim"), deadline = Date.now() + 1000;
      while (true) {
        try { fs.mkdirSync(reclaim, { mode: 0o700 }); break; }
        catch (error) {
          if (errorCode(error) === "ENOENT") return;
          if (errorCode(error) !== "EEXIST") throw error;
          if (Date.now() >= deadline) throw failure("SETTINGS_BUSY", "Cannot release settings lock during recovery");
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
        }
      }
      const raw = readPrivate(path.join(lock, "owner.json"), fs);
      if ((raw && LockOwner.parse(JSON.parse(raw)).token === token) || (!raw && allowMissingOwner))
        fs.rmSync(lock, { recursive: true });
      else fs.rmdirSync(reclaim);
    }
    try {
      atomicWrite(path.join(lock, "owner.json"), { pid: process.pid, token }, fs);
    } catch (error) {
      release(true);
      throw error;
    }
    try {
      return run();
    } finally {
      release();
    }
  }
  function read(locked = false): StoredFolders {
    const value = readPrivate(file, fs);
    if (value === null) return { version: 2, folders: {} };
    try {
      const json: unknown = JSON.parse(value);
      if (typeof json === "object" && json !== null && "version" in json && json.version === 1) {
        if (!locked) return withLock(() => read(true));
        const old = Old.parse(json),
          backup = file + ".v1.bak";
        const backupBefore = readPrivate(backup, fs);
        const migrated: StoredFolders = {
          version: 2,
          folders: Object.fromEntries(
            Object.entries(old.folders).map(([id, entry]) => [
              id,
              { ...entry, provider: providerFor(id) },
            ]),
          ),
        };
        onMigration?.({ before: value, after: JSON.stringify(migrated), backupBefore });
        if (backupBefore === null) atomicWrite(backup, value, fs);
        atomicWrite(file, migrated, fs);
        return migrated;
      }
      return Stored.parse(json);
    } catch (error) {
      if (["UNSAFE_PROFILE", "SETTINGS_BUSY"].includes(errorCode(error) ?? "")) throw error;
      throw failure(
        "SETTINGS_INVALID",
        "Cannot read workspace-folders.json: " + errorMessage(error),
      );
    }
  }
  read();
  return {
    getWorkspace(workspaceId, provider = providerFor(workspaceId)) {
      const entry = read().folders[workspaceId];
      if (entry && entry.provider !== provider)
        throw failure("SETTINGS_INVALID", "Workspace provider mismatch");
      return entry ? { ...entry } : null;
    },
    setWorkspace(workspaceId, entry) {
      if (
        !key.safeParse(workspaceId).success ||
        !folder.safeParse(entry).success ||
        entry.provider !== providerFor(workspaceId)
      )
        throw failure("SETTINGS_INVALID", "Invalid workspace folder");
      return withLock(() => {
        const saved = read(true);
        if (
          saved.folders[workspaceId] &&
          saved.folders[workspaceId].provider !== entry.provider
        )
          throw failure("SETTINGS_INVALID", "Workspace provider mismatch");
        atomicWrite(
          file,
          { version: 2, folders: { ...saved.folders, [workspaceId]: entry } },
          fs,
        );
        return { ...entry };
      });
    },
  };
}
export function managementCredential({ profile, create = false, fs = nodeFs }: { profile: string; create?: boolean; fs?: FileSystem }): string | null {
  privateProfile(profile, fs);
  const file = path.join(profile, "management-credential.json"),
    raw = readPrivate(file, fs);
  if (raw === null) {
    if (!create) return null;
    const token = randomBytes(32).toString("hex"),
      temp = file + "." + randomUUID();
    try {
      fs.writeFileSync(temp, JSON.stringify({ token }), {
        flag: "wx",
        mode: 0o600,
      });
      try {
        fs.linkSync(temp, file);
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
      }
    } finally {
      try {
        fs.unlinkSync(temp);
      } catch (error) {
        if (errorCode(error) !== "ENOENT") throw error;
      }
    }
    return managementCredential({ profile, fs });
  }
  try {
    const parsed = z
      .strictObject({ token: z.string().regex(/^[a-f0-9]{64}$/) })
      .parse(JSON.parse(raw));
    fs.chmodSync(file, 0o600);
    return parsed.token;
  } catch {
    throw failure("SETTINGS_INVALID", "Invalid management credential");
  }
}
