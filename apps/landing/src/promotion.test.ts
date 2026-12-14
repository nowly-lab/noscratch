import { test } from "node:test";
import assert from "node:assert/strict";
import { promoteRelease, type RemoteStore } from "./promotion";
import type { Release } from "./releases";
const release: Release = {
  version: "0.5.0",
  arch: "arm64",
  publishedAt: "2026-10-25T00:00:00Z",
  assets: [
    {
      name: "Slack-Terminal-0.5.0-arm64.dmg",
      size: 3,
      sha512: Buffer.alloc(64).toString("base64"),
      kind: "dmg",
    },
  ],
};
function store() {
  const entries = new Map<string, { body: Buffer; etag: string }>();
  let sequence = 0;
  const writes: string[] = [];
  const remote: RemoteStore = {
    async read(key) {
      return entries.get(key) ?? null;
    },
    async put(key, body, condition) {
      const old = entries.get(key);
      if (condition === "absent" ? !!old : old?.etag !== condition) return false;
      entries.set(key, { body, etag: String(++sequence) });
      writes.push(key);
      return true;
    },
    async remove(key, etag) {
      if (entries.get(key)?.etag === etag) entries.delete(key);
    },
  };
  return { remote, entries, writes };
}
test("old release retry cannot downgrade stable, including interrupted newer manifest", async () => {
  for (const key of ["stable/release.json", "stable/latest-mac.yml"]) {
    const s = store();
    s.entries.set(key, {
      body: Buffer.from(JSON.stringify({ ...release, version: "0.6.0" })),
      etag: "old",
    });
    await assert.rejects(
      promoteRelease(s.remote, release, "version: 0.5.0\n", []),
      /RELEASE_DOWNGRADE/,
    );
    assert.deepEqual(s.writes, ["control/publish-lock"]);
  }
});
test("competing publishers cannot overwrite immutable bytes and promotion is ordered", async () => {
  const s = store();
  const file = { key: "versions/0.5.0/Slack-Terminal-0.5.0-arm64.dmg", body: Buffer.from("dmg") };
  const result = await Promise.allSettled([
    promoteRelease(s.remote, release, "version: 0.5.0\n", [file]),
    promoteRelease(s.remote, release, "version: 0.5.0\n", [{ ...file, body: Buffer.from("bad") }]),
  ]);
  assert.equal(result.filter((x) => x.status === "fulfilled").length, 1);
  assert.equal(s.entries.get(file.key)?.body.toString(), "dmg");
  assert.deepEqual(s.writes.slice(-3), [
    "versions/0.5.0/release.json",
    "stable/latest-mac.yml",
    "stable/release.json",
  ]);
  assert.ok(!s.entries.has("control/publish-lock"));
  await promoteRelease(s.remote, release, "version: 0.5.0\n", [file]);
  await assert.rejects(
    promoteRelease(s.remote, release, "version: 0.5.0\n", [{ ...file, body: Buffer.from("bad") }]),
    /IMMUTABLE_RELEASE_CONFLICT/,
  );
});
