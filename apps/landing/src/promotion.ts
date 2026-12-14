import { randomUUID } from "node:crypto";
import { parse } from "yaml";
import type { Release } from "./releases.ts";
export interface RemoteObject {
  body: Buffer;
  etag: string;
}
export interface RemoteStore {
  read(key: string): Promise<RemoteObject | null>;
  put(key: string, body: Buffer, condition: "absent" | string): Promise<boolean>;
  remove(key: string, etag: string): Promise<void>;
}
function compare(a: string, b: string) {
  const x = a.split(".").map(Number),
    y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}
function remoteVersion(bytes: Buffer): string {
  const parsed = parse(bytes.toString());
  if (typeof parsed?.version !== "string" || !/^\d+\.\d+\.\d+$/.test(parsed.version))
    throw Error("INVALID_CURRENT_RELEASE");
  return parsed.version;
}
export async function promoteRelease(
  store: RemoteStore,
  release: Release,
  manifest: string,
  files: { key: string; body: Buffer }[],
): Promise<void> {
  const lockKey = "control/publish-lock",
    token = Buffer.from(randomUUID());
  if (!(await store.put(lockKey, token, "absent"))) throw Error("PUBLICATION_IN_PROGRESS");
  const lock = await store.read(lockKey);
  if (!lock || !lock.body.equals(token)) throw Error("PUBLICATION_LOCK_CHANGED");
  try {
    const previous = new Map<string, RemoteObject | null>();
    for (const key of ["stable/latest-mac.yml", "stable/release.json"]) {
      const object = await store.read(key);
      previous.set(key, object);
      if (object && compare(remoteVersion(object.body), release.version) > 0)
        throw Error("RELEASE_DOWNGRADE");
    }
    const descriptor = Buffer.from(JSON.stringify(release));
    const immutable = [
      ...files,
      { key: `versions/${release.version}/release.json`, body: descriptor },
    ];
    // Check every immutable conflict before any release object write.
    for (const file of immutable) {
      const existing = await store.read(file.key);
      if (existing && !existing.body.equals(file.body))
        throw Error("IMMUTABLE_RELEASE_CONFLICT:" + file.key);
    }
    for (const file of immutable) {
      if (!(await store.put(file.key, file.body, "absent"))) {
        const prior = await store.read(file.key);
        if (!prior?.body.equals(file.body)) throw Error("IMMUTABLE_RELEASE_CONFLICT:" + file.key);
      }
      const verified = await store.read(file.key);
      if (!verified?.body.equals(file.body)) throw Error("UPLOADED_CHECKSUM_MISMATCH:" + file.key);
    }
    for (const [key, body] of [
      ["stable/latest-mac.yml", Buffer.from(manifest)],
      ["stable/release.json", descriptor],
    ] as const) {
      const prior = previous.get(key);
      if (!(await store.put(key, body, prior?.etag ?? "absent")))
        throw Error("PROMOTION_CHANGED:" + key);
      const verified = await store.read(key);
      if (!verified?.body.equals(body)) throw Error("PROMOTION_VERIFICATION_FAILED:" + key);
    }
  } finally {
    await store.remove(lockKey, lock.etag);
  }
}
