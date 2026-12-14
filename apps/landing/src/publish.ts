import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { parse, stringify } from "yaml";
import { z } from "zod";
import { parseRelease, type Release } from "./releases.ts";
const origin = "https://noscratch.nowly.co.jp";
const checksum = z.string().regex(/^[A-Za-z0-9+/]{86}==$/);
const fileSchema = z.strictObject({
  url: z.string().regex(/^(?:Noscratch|Slack-Terminal)-[0-9.]+-arm64\.(zip|dmg)$/),
  sha512: checksum,
  size: z.number().int().positive(),
});
const metadataSchema = z.strictObject({
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  files: z.array(fileSchema).length(2),
  path: z.string(),
  sha512: checksum,
  releaseDate: z.iso.datetime(),
});
export async function prepareRelease(directory: string): Promise<{
  release: Release;
  manifest: string;
  files: { key: string; file: string; sha512: string; size: number }[];
}> {
  const metadata = metadataSchema.parse(
    parse(await fs.readFile(path.join(directory, "latest-mac.yml"), "utf8")),
  );
  if (
    !metadata.files.some((f) => f.url.endsWith(".zip")) ||
    !metadata.files.some((f) => f.url.endsWith(".dmg")) ||
    metadata.path !== metadata.files[0].url ||
    metadata.sha512 !== metadata.files[0].sha512
  )
    throw Error("INVALID_RELEASE_METADATA");
  const files = [];
  const assets: Release["assets"] = [];
  for (const info of metadata.files) {
    if (
      !["Noscratch", "Slack-Terminal"].some((prefix) =>
        info.url.startsWith(`${prefix}-${metadata.version}-arm64.`),
      )
    )
      throw Error("VERSION_MISMATCH");
    for (const name of [info.url, info.url + ".blockmap"]) {
      const file = path.join(directory, name),
        bytes = await fs.readFile(file),
        sha512 = createHash("sha512").update(bytes).digest("base64");
      if (name === info.url && (bytes.length !== info.size || sha512 !== info.sha512))
        throw Error("CHECKSUM_MISMATCH");
      files.push({ key: `versions/${metadata.version}/${name}`, file, sha512, size: bytes.length });
      assets.push({
        name,
        size: bytes.length,
        sha512,
        kind: name.endsWith(".blockmap") ? "blockmap" : name.endsWith(".dmg") ? "dmg" : "zip",
      });
    }
  }
  const release = parseRelease({
    version: metadata.version,
    arch: "arm64",
    publishedAt: metadata.releaseDate,
    assets,
  });
  if (!release) throw Error("INVALID_RELEASE_DESCRIPTOR");
  const absolute = (name: string) => `${origin}/releases/versions/${metadata.version}/${name}`;
  return {
    release,
    files,
    manifest: stringify({
      ...metadata,
      files: metadata.files.map((f) => ({ ...f, url: absolute(f.url) })),
      path: absolute(metadata.path),
    }),
  };
}
