import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRelease, serveRelease, type ReleaseBucket, type StoredObject } from "./releases.ts";
const descriptor = {
  version: "0.5.0",
  arch: "arm64",
  publishedAt: "2026-10-25T00:00:00Z",
  assets: [
    {
      name: "Slack-Terminal-0.5.0-arm64.dmg",
      size: 10,
      sha512: Buffer.alloc(64).toString("base64"),
      kind: "dmg",
    },
  ],
};
function bucket(): ReleaseBucket {
  const entries = new Map<string, string>([
    ["versions/0.5.0/release.json", JSON.stringify(descriptor)],
    ["stable/release.json", JSON.stringify(descriptor)],
    ["versions/0.5.0/Slack-Terminal-0.5.0-arm64.dmg", "0123456789"],
  ]);
  return {
    async get(key, options) {
      const value = entries.get(key);
      if (value === undefined) return null;
      let data = new TextEncoder().encode(value);
      const size = data.byteLength;
      const offset = options?.range?.offset ?? 0;
      data = data.slice(offset, options?.range ? offset + options.range.length : undefined);
      return {
        body: new Blob([data]).stream(),
        size,
        etag: '"fixture"',
        async text() {
          return new TextDecoder().decode(data);
        },
      } satisfies StoredObject;
    },
  };
}
const url =
  "https://slack-terminal.nowly.co.jp/releases/versions/0.5.0/Slack-Terminal-0.5.0-arm64.dmg";
test("descriptor rejects malformed version, unsafe asset, bad checksum and extra fields", () => {
  assert.ok(parseRelease(descriptor));
  for (const value of [
    { ...descriptor, version: "../x" },
    { ...descriptor, other: true },
    { ...descriptor, assets: [{ ...descriptor.assets[0], name: "../secret" }] },
    { ...descriptor, assets: [{ ...descriptor.assets[0], sha512: "x" }] },
  ])
    assert.equal(parseRelease(value), null);
});
test("download GET and HEAD preserve exact size and content type", async () => {
  const response = await serveRelease(new Request(url), bucket());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-length"), "10");
  assert.equal(response.headers.get("content-type"), "application/x-apple-diskimage");
  assert.equal(await response.text(), "0123456789");
  const head = await serveRelease(new Request(url, { method: "HEAD" }), bucket());
  assert.equal(head.headers.get("content-length"), "10");
  assert.equal(await head.text(), "");
});
test("normal, open-ended and suffix byte ranges", async () => {
  for (const [range, body, contentRange] of [
    ["bytes=2-4", "234", "bytes 2-4/10"],
    ["bytes=7-", "789", "bytes 7-9/10"],
    ["bytes=-3", "789", "bytes 7-9/10"],
  ]) {
    const response = await serveRelease(new Request(url, { headers: { Range: range } }), bucket());
    assert.equal(response.status, 206);
    assert.equal(response.headers.get("content-range"), contentRange);
    assert.equal(response.headers.get("content-length"), String(body.length));
    assert.equal(await response.text(), body);
  }
});
test("unsatisfiable or multiple ranges return416; if-range mismatch serves full file", async () => {
  for (const range of ["bytes=99-", "bytes=0-1,4-5", "bytes=-0"])
    assert.equal(
      (await serveRelease(new Request(url, { headers: { Range: range } }), bucket())).status,
      416,
    );
  assert.equal(
    (
      await serveRelease(
        new Request(url, { headers: { Range: "bytes=2-4", "If-Range": '"old"' } }),
        bucket(),
      )
    ).status,
    200,
  );
});
test("conditional download has304 without body", async () => {
  const response = await serveRelease(
    new Request(url, { headers: { "If-None-Match": '"fixture"' } }),
    bucket(),
  );
  assert.equal(response.status, 304);
  assert.equal(await response.text(), "");
});
test("missing/unpublished objects and traversal are unavailable, POST is405", async () => {
  for (const suffix of ["unpublished.dmg", "%2e%2e%2fsecret", "release.json"])
    assert.equal(
      (await serveRelease(new Request(url.replace(/[^/]+$/, suffix)), bucket())).status,
      404,
    );
  assert.equal((await serveRelease(new Request(url, { method: "POST" }), bucket())).status, 405);
  assert.equal(
    (
      await serveRelease(new Request(url), {
        async get() {
          return null;
        },
      })
    ).status,
    404,
  );
});
test("descriptor rejects file kind that disagrees with extension", () => {
  assert.equal(
    parseRelease({
      ...descriptor,
      assets: [{ ...descriptor.assets[0], name: "Slack-Terminal-0.5.0-arm64.zip", kind: "dmg" }],
    }),
    null,
  );
});
test("Noscratch descriptors are supported while legacy release filenames stay valid", () => {
  assert.ok(
    parseRelease({
      ...descriptor,
      version: "0.5.1",
      assets: [{ ...descriptor.assets[0], name: "Noscratch-0.5.1-arm64.dmg" }],
    }),
  );
  assert.ok(parseRelease(descriptor));
  assert.equal(
    parseRelease({
      ...descriptor,
      assets: [{ ...descriptor.assets[0], name: "Noscratch-0.6.0-arm64.dmg" }],
    }),
    null,
  );
});
