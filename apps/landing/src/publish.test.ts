import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { parse } from "yaml";
import { prepareRelease } from "./publish.ts";
test("feed URLs and blockmaps resolve immutable versioned signed bytes", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "slack-publish-"));
  try {
    const files = [];
    for (const extension of ["zip", "dmg"]) {
      const name = `Slack-Terminal-0.5.0-arm64.${extension}`,
        bytes = Buffer.from(extension);
      await writeFile(path.join(directory, name), bytes);
      await writeFile(path.join(directory, name + ".blockmap"), "map");
      files.push({
        url: name,
        size: bytes.length,
        sha512: createHash("sha512").update(bytes).digest("base64"),
      });
    }
    await writeFile(
      path.join(directory, "latest-mac.yml"),
      JSON.stringify({
        version: "0.5.0",
        files,
        path: files[0].url,
        sha512: files[0].sha512,
        releaseDate: "2026-10-25T00:00:00Z",
      }),
    );
    const result = await prepareRelease(directory);
    const manifest = parse(result.manifest);
    assert.equal(
      manifest.path,
      "https://noscratch.nowly.co.jp/releases/versions/0.5.0/Slack-Terminal-0.5.0-arm64.zip",
    );
    assert.equal(
      manifest.files[1].url,
      "https://noscratch.nowly.co.jp/releases/versions/0.5.0/Slack-Terminal-0.5.0-arm64.dmg",
    );
    assert.equal(result.release.assets.length, 4);
    assert.ok(result.release.assets.some((x) => x.name.endsWith(".zip.blockmap")));
    await writeFile(path.join(directory, files[0].url), "tampered");
    await assert.rejects(prepareRelease(directory), /CHECKSUM_MISMATCH/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
