import { AwsClient } from "aws4fetch";
import { z } from "zod";
import type { RemoteStore } from "../src/promotion.ts";
import { accountId, bucket, jsonApi } from "./cloudflare.mts";
const Credentials = z.looseObject({ accessKeyId: z.string(), secretAccessKey: z.string(), sessionToken: z.string() });
export async function createReleaseStore(): Promise<RemoteStore> {
  const parentAccessKeyId = process.env.CLOUDFLARE_R2_PARENT_ACCESS_KEY_ID;
  if (!parentAccessKeyId) throw Error("CLOUDFLARE_R2_PARENT_ACCESS_KEY_ID_REQUIRED");
  const credentials = await jsonApi(`accounts/${accountId}/r2/temp-access-credentials`, Credentials, {
    method: "POST",
    body: JSON.stringify({
      bucket,
      parentAccessKeyId,
      permission: "object-read-write",
      ttlSeconds: 900,
      prefixes: ["versions/", "stable/", "control/", "verification/"],
    }),
  });
  const client = new AwsClient({
    accessKeyId: credentials.accessKeyId,
    secretAccessKey: credentials.secretAccessKey,
    sessionToken: credentials.sessionToken,
    service: "s3",
    region: "auto",
  });
  const url = (key: string) =>
    `https://${accountId}.r2.cloudflarestorage.com/${bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;
  async function request(key: string, options: RequestInit) {
    return client.fetch(url(key), options);
  }
  return {
    async read(key) {
      const r = await request(key, { method: "GET" });
      if (r.status === 404) return null;
      if (!r.ok) throw Error("R2_READ_" + r.status);
      const etag = r.headers.get("etag");
      if (etag === null) throw Error("R2_READ_ETAG_MISSING");
      return { body: Buffer.from(await r.arrayBuffer()), etag };
    },
    async put(key, body, condition) {
      const r = await request(key, {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          ...(condition === "absent" ? { "If-None-Match": "*" } : { "If-Match": condition }),
        },
        body,
      });
      if ([409, 412].includes(r.status)) return false;
      if (!r.ok) throw Error("R2_WRITE_" + r.status);
      return true;
    },
    async remove(key, etag) {
      const r = await request(key, { method: "DELETE", headers: { "If-Match": etag } });
      if (!r.ok) throw Error("R2_LOCK_RELEASE_" + r.status);
    },
  };
}
