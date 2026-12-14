import { z } from "zod";
import { readChromeRelease } from "./chrome.ts";
const version = z.string().regex(/^\d+\.\d+\.\d+$/);
const asset = z.strictObject({
  name: z
    .string()
    .regex(/^(?:Noscratch|Slack-Terminal)-[0-9.]+-arm64\.(?:dmg|zip)(?:\.blockmap)?$/),
  size: z.number().int().positive(),
  sha512: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
  kind: z.enum(["dmg", "zip", "blockmap"]),
});
const schema = z
  .strictObject({
    version,
    arch: z.literal("arm64"),
    publishedAt: z.iso.datetime(),
    assets: z.array(asset).min(1).max(8),
  })
  .superRefine((r, c) => {
    if (
      new Set(r.assets.map((x) => x.name)).size !== r.assets.length ||
      !r.assets.some((x) => x.kind === "dmg") ||
      r.assets.some(
        (x) =>
          !["Noscratch", "Slack-Terminal"].some((prefix) =>
            x.name.startsWith(`${prefix}-${r.version}-arm64.`),
          ) ||
          (x.kind === "blockmap" ? !x.name.endsWith(".blockmap") : !x.name.endsWith("." + x.kind)),
      )
    )
      c.addIssue({ code: "custom", message: "Release assets do not match version" });
  });
export type Release = z.infer<typeof schema>;
export interface StoredObject {
  body: ReadableStream<Uint8Array>;
  size: number;
  etag: string;
  text(): Promise<string>;
}
export interface ReleaseBucket {
  get(
    key: string,
    options?: { range?: { offset: number; length: number } },
  ): Promise<StoredObject | null>;
}
export function parseRelease(value: object): Release | null {
  const result = schema.safeParse(value);
  return result.success ? result.data : null;
}
export async function readRelease(bucket: ReleaseBucket, key: string): Promise<Release | null> {
  try {
    const object = await bucket.get(key);
    if (!object || object.size > 16000) return null;
    return parseRelease(JSON.parse(await object.text()));
  } catch {
    return null;
  }
}
export async function getPublishedRelease(bucket: ReleaseBucket): Promise<Release | null> {
  return readRelease(bucket, "stable/release.json");
}
function byteRange(value: string, size: number): { offset: number; length: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2])) return null;
  let start: number, end: number;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  }
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start < size && start <= end
    ? { offset: start, length: end - start + 1 }
    : null;
}
export async function serveRelease(request: Request, bucket: ReleaseBucket): Promise<Response> {
  const noStore = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
  if (!["GET", "HEAD"].includes(request.method))
    return new Response(null, { status: 405, headers: { ...noStore, Allow: "GET, HEAD" } });
  const raw = new URL(request.url).pathname;
  let pathname: string;
  try {
    pathname = decodeURIComponent(raw);
  } catch {
    return new Response(null, { status: 404, headers: noStore });
  }
  if (pathname.includes("..") || pathname.includes("\\"))
    return new Response(null, { status: 404, headers: noStore });
  const chrome = pathname.startsWith("/releases/chrome/");
  const routePath = chrome ? pathname.replace("/releases/chrome/", "/releases/") : pathname;
  const stable = /^\/releases\/stable\/(latest-mac\.yml|release\.json)$/.exec(routePath);
  if (stable) {
    if (chrome && stable[1] !== "release.json") return new Response(null, { status: 404, headers: noStore });
    const item = await bucket.get((chrome ? "stable/chrome/" : "stable/") + stable[1]);
    if (!item || item.size > 16000) return new Response(null, { status: 404, headers: noStore });
    return new Response(request.method === "HEAD" ? null : item.body, {
      headers: {
        ...noStore,
        "Content-Type": stable[1].endsWith("json") ? "application/json" : "application/yaml",
        "Content-Length": String(item.size),
      },
    });
  }
  const match = /^\/releases\/versions\/(\d+\.\d+\.\d+)\/([^/]+)$/.exec(routePath);
  if (!match) return new Response(null, { status: 404, headers: noStore });
  const prefix = chrome ? "versions/chrome" : "versions";
  const release = chrome
    ? await readChromeRelease(bucket, `${prefix}/${match[1]}/release.json`)
    : await readRelease(bucket, `${prefix}/${match[1]}/release.json`);
  const file = release?.assets.find((x) => x.name === match[2]);
  if (!file) return new Response(null, { status: 404, headers: noStore });
  const key = `${prefix}/${match[1]}/${file.name}`;
  let item = await bucket.get(key, { range: { offset: 0, length: 1 } });
  if (!item || item.size !== file.size)
    return new Response(null, { status: 404, headers: noStore });
  const etag = item.etag;
  const headers = new Headers({
    "Cache-Control": "public, max-age=31536000, immutable",
    "X-Content-Type-Options": "nosniff",
    "Accept-Ranges": "bytes",
    ETag: item.etag,
    "Content-Type":
      file.kind === "dmg"
        ? "application/x-apple-diskimage"
        : file.kind === "zip"
          ? "application/zip"
          : "application/octet-stream",
    "Content-Disposition": `attachment; filename="${file.name}"`,
    "Content-Length": String(file.size),
  });
  if (
    (request.headers.get("If-None-Match") || "")
      .split(/\s*,\s*/)
      .some((x) => x === "*" || x === etag)
  ) {
    await item.body.cancel();
    return new Response(null, { status: 304, headers });
  }
  const rangeHeader = request.headers.get("Range");
  const useRange =
    rangeHeader &&
    (!request.headers.has("If-Range") || request.headers.get("If-Range") === item.etag);
  const range = useRange ? byteRange(rangeHeader, file.size) : undefined;
  await item.body.cancel();
  if (range === null)
    return new Response(null, {
      status: 416,
      headers: { ...noStore, "Content-Range": `bytes */${file.size}` },
    });
  if (range) {
    headers.set("Content-Length", String(range.length));
    headers.set(
      "Content-Range",
      `bytes ${range.offset}-${range.offset + range.length - 1}/${file.size}`,
    );
  }
  if (request.method === "HEAD") return new Response(null, { status: range ? 206 : 200, headers });
  item = await bucket.get(key, range ? { range } : undefined);
  if (!item) return new Response(null, { status: 404, headers: noStore });
  return new Response(item.body, { status: range ? 206 : 200, headers });
}
