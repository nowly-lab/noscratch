import { env } from "cloudflare:workers";
import type { ReleaseBucket } from "./releases.ts";
export function releaseBucket(): ReleaseBucket {
  const bucket = (env as CloudflareEnv).RELEASES;
  return {
    async get(key, options) {
      const item = await bucket.get(key, options);
      if (!item) return null;
      return { body: item.body, size: item.size, etag: item.httpEtag, text: () => item.text() };
    },
  };
}
