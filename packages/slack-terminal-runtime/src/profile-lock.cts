import * as nodeFs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { privateProfile, readPrivate, atomicWrite, failure, type FileSystem } from "./descriptor.cjs";
import { errorCode } from "./errors.cjs";
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
// owner.json names the lock's owner in the shape released versions write, exactly; any other shape
// is ambiguous and is never reclaimed or taken for ours.
const OwnerRecord = z.strictObject({ pid: z.number().int().positive(), token: z.string() });
// The reclaim marker names its holder. Version 1 is the only protocol this code knows: a marker
// with v 1 may carry extra fields, which by contract never change its meaning (a change of meaning
// takes a new version). A marker of another or no version is never broken.
const MARKER_VERSION = 1;
const MarkerRecord = z.looseObject({ v: z.literal(MARKER_VERSION), pid: z.number().int().positive(), token: z.uuid() });
type Holder = { pid: number; token: string };
// Parses a private JSON record; anything unreadable, malformed or of another shape is null.
function readRecord<T extends Holder>(file: string, schema: z.ZodType<T>, fs: FileSystem): T | null {
  try {
    const text = readPrivate(file, fs);
    if (text === null) return null;
    const parsed = schema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
// Only ESRCH proves the process is gone; EPERM and any other answer count as alive.
function exited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return errorCode(error) === "ESRCH";
  }
}
// Errors from creating the reclaim marker while the lock is being created, moved or removed by
// another process. macOS reports EINVAL for a file created inside a folder that is being removed.
const MARKER_RACES = new Set(["EEXIST", "ENOENT", "EINVAL", "ENOTDIR"]);
type Marker = "held" | "busy" | "gone";
function markerRace(error: Error, directory: string, fs: FileSystem): Marker {
  const code = errorCode(error) ?? "";
  if (!MARKER_RACES.has(code)) throw error;
  if (code !== "ENOENT") return "busy";
  try {
    fs.lstatSync(directory);
    return "busy";
  } catch {
    return "gone";
  }
}
// Retries a stat a few times on a transient error; a missing path is an answer, not an error.
function statWithRetry<T>(read: () => T): T {
  for (let attempt = 1; ; attempt++) {
    try {
      return read();
    } catch (error) {
      if (attempt >= 3 || ["ENOENT", "ENOTDIR"].includes(errorCode(error) ?? "")) throw error;
    }
  }
}
// Gives a marker back; one that is already gone (a released version removed the lock folder in
// place under its holder) needs nothing more.
function giveBack(marker: string, fs: FileSystem): void {
  try {
    fs.unlinkSync(marker);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}
// A marker whose holder exited can never be given back. Its holder's token is used once: only the
// process that creates `reclaim.break.<token>` may remove that marker, and break files are never
// removed (they leave with the lock folder), so a marker instance is broken at most once. While the
// dead marker is in place nobody can move the lock, so the re-read and the unlink see the same marker.
// A marker that is not a holder record (a legacy folder or an empty file) is never broken.
function breakDeadMarker(directory: string, fs: FileSystem): void {
  const marker = path.join(directory, "reclaim");
  const dead = readRecord(marker, MarkerRecord, fs);
  if (!dead || !exited(dead.pid)) return;
  try {
    fs.closeSync(fs.openSync(path.join(directory, `reclaim.break.${dead.token}`), "wx", 0o600));
  } catch {
    return;
  }
  if (readRecord(marker, MarkerRecord, fs)?.token === dead.token) giveBack(marker, fs);
}
// The reclaim marker is the only right to move a lock folder away or to write its owner record. It
// is linked into place from a temporary file that already holds its record, so it never exists
// without naming its holder. The temporary file lives in the sibling folder `<lock>.markers` (same
// file system, removed when empty): taking a marker adds only `reclaim` to the lock folder (released
// versions delete that folder in place, which any other entry would make fail), and no file to the
// folder holding the lock (the installer backs up every regular file of the profile root). Breaking
// a dead marker adds `reclaim.break.<token>`, and an adopting owner writes owner.json, as usual. Its creator holds it only if the file at the lock's marker path is the
// very file it created (same inode). A path resolved just before the lock was moved aside creates
// the marker in the retired folder instead, and that creator must not act on the live lock.
function takeMarker(directory: string, fs: FileSystem): Marker {
  const marker = path.join(directory, "reclaim");
  const markers = `${directory}.markers`;
  const temp = path.join(markers, randomUUID());
  let fd: number;
  try {
    fs.mkdirSync(markers, { recursive: true, mode: 0o700 });
    // ENOENT: another contender removed the empty folder just now; the caller tries again.
    fd = fs.openSync(temp, "wx", 0o600);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return markerRace(error, directory, fs);
  }
  try {
    try {
      fs.writeSync(fd, JSON.stringify({ v: MARKER_VERSION, pid: process.pid, token: randomUUID() }));
      fs.linkSync(temp, marker);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      const state = markerRace(error, directory, fs);
      if (errorCode(error) === "EEXIST") breakDeadMarker(directory, fs);
      return state;
    }
    // The open descriptor keeps the created file's inode allocated while it is compared.
    // A stat that keeps failing leaves the marker in place: the lock then stays closed until this
    // process exits and its marker can be broken.
    const created = statWithRetry(() => fs.fstatSync(fd));
    let live;
    try {
      live = statWithRetry(() => fs.lstatSync(marker));
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes(errorCode(error) ?? "")) return "busy";
      throw error;
    }
    return live.ino === created.ino && live.dev === created.dev ? "held" : "busy";
  } finally {
    fs.closeSync(fd);
    try {
      fs.unlinkSync(temp);
    } catch {}
    // Best effort: another contender's file keeps it (ENOTEMPTY) and that contender removes it.
    try {
      fs.rmdirSync(markers);
    } catch {}
  }
}
// Moves a lock folder to a unique name, so its name is free at once and nobody can enter it while
// it is removed. Removing the retired folder is best effort: a marker created in it by a stale
// path is retried away, and anything left over never blocks the lock.
function retire(directory: string, kind: "reclaimed" | "released", fs: FileSystem): void {
  const retired = `${directory}.${kind}.${randomUUID()}`;
  fs.renameSync(directory, retired);
  try {
    fs.rmSync(retired, { recursive: true, force: true, maxRetries: 3, retryDelay: 5 });
  } catch {}
}
// Assumes a local disk (the private profile): rename and link are atomic and never report failure
// after acting, which network filesystems do not guarantee.
// A directory lock owned by one process: owner.json carries its pid and a random token.
// Only a provably dead owner is reclaimed, by one reclaim-marker holder at a time; a live owner, an
// unreadable owner record or a marker of a live holder waits until the deadline and fails closed as
// PROFILE_LOCKED. Release removes only the caller's own lock.
// adoptOwnerless: the lock is owned by whoever writes owner.json while holding the marker, not by
// mkdir, so a folder without an owner record (left by a crash) is taken over. Every user of one lock
// name must agree on it: service.lock keeps ownership by mkdir, which released app versions use.
export async function acquireProfileLock({
  profile,
  name = "service.lock",
  timeoutMs = 10000,
  fs = nodeFs,
  adoptOwnerless = false,
}: {
  profile: string;
  name?: string;
  timeoutMs?: number;
  fs?: FileSystem;
  adoptOwnerless?: boolean;
}): Promise<() => Promise<void>> {
  privateProfile(profile, fs);
  const directory = path.join(profile, name),
    marker = path.join(directory, "reclaim"),
    ownerFile = path.join(directory, "owner.json"),
    token = randomUUID(),
    deadline = Date.now() + timeoutMs;
  while (true) {
    let created = false;
    try {
      fs.mkdirSync(directory, { mode: 0o700 });
      created = true;
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
    if (created && !adoptOwnerless) {
      try {
        atomicWrite(ownerFile, { pid: process.pid, token }, fs);
      } catch (error) {
        // Nobody reclaims a lock without an owner record, so remove the new folder, waiting for a
        // contender that is looking inside it to leave. If it cannot be removed, it stays and
        // later acquires fail closed.
        const giveUp = Date.now() + timeoutMs;
        while (true) {
          try {
            fs.rmdirSync(directory);
            break;
          } catch (removal) {
            if (errorCode(removal) !== "ENOTEMPTY" || Date.now() >= giveUp) break;
            await sleep(1);
          }
        }
        throw error;
      }
      break;
    }
    let info;
    try {
      info = fs.lstatSync(directory);
    } catch (error) {
      if (errorCode(error) === "ENOENT") continue;
      throw error;
    }
    if (
      info.isSymbolicLink() ||
      !info.isDirectory() ||
      (process.getuid && info.uid !== process.getuid())
    ) {
      throw failure("UNSAFE_PROFILE", "Unsafe service lock");
    }
    const state = takeMarker(directory, fs);
    if (state === "gone") continue;
    if (state === "held") {
      let outcome: "acquired" | "retired" | "wait" = "wait";
      try {
        let missing = false;
        try {
          missing = readPrivate(ownerFile, fs) === null;
        } catch {}
        if (missing && adoptOwnerless) {
          try {
            atomicWrite(ownerFile, { pid: process.pid, token }, fs);
            outcome = "acquired";
          } catch (error) {
            // The marker moves away with the owner-less folder, so nothing is left behind.
            try {
              retire(directory, "released", fs);
              outcome = "retired";
            } catch {}
            throw error;
          }
        } else {
          const owner = readRecord(ownerFile, OwnerRecord, fs);
          if (owner && exited(owner.pid)) {
            // The marker moves away with the dead lock, so the lock name is free in one step.
            retire(directory, "reclaimed", fs);
            outcome = "retired";
          }
        }
      } finally {
        if (outcome !== "retired") giveBack(marker, fs);
      }
      if (outcome === "acquired") break;
      if (outcome === "retired") continue;
    }
    if (Date.now() >= deadline)
      throw failure(
        "PROFILE_LOCKED",
        "Profile is locked by another service operation",
      );
    await sleep(Math.min(25, Math.max(1, deadline - Date.now())));
  }
  let releasing: Promise<void> | undefined;
  return () => {
    if (!releasing)
      releasing = (async () => {
        const releaseDeadline = Date.now() + timeoutMs;
        while (true) {
          const state = takeMarker(directory, fs);
          if (state === "gone") return;
          if (state === "held") break;
          if (Date.now() >= releaseDeadline)
            throw failure(
              "PROFILE_LOCKED",
              "Cannot release profile lock while reclamation is in progress",
            );
          await sleep(1);
        }
        if (readRecord(ownerFile, OwnerRecord, fs)?.token !== token) {
          giveBack(marker, fs);
          return;
        }
        try {
          retire(directory, "released", fs);
        } catch (error) {
          // retire throws only before the lock moved, so the marker is still in the live lock.
          giveBack(marker, fs);
          throw error;
        }
      })();
    return releasing;
  };
}
