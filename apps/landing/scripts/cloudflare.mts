import { pathToFileURL } from "node:url";
import { z } from "zod";
export const accountId = "53037fdcbf48525b9841c197421b8de8",
  zoneId = "c26273ba2cd8df86594849a0e0900b7d",
  worker = "slack-terminal-downloads",
  bucket = "slack-terminal-releases",
  hostname = "noscratch.nowly.co.jp";
export type ApiOptions = { method?: string; body?: string; headers?: Record<string, string> };
export async function api(endpoint: string, { method = "GET", body, headers = {} }: ApiOptions = {}): Promise<Response> {
  if (!process.env.CLOUDFLARE_API_TOKEN) throw Error("CLOUDFLARE_API_TOKEN_REQUIRED");
  const response = await fetch(`https://api.cloudflare.com/client/v4/${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`,
      ...(body && typeof body === "string" ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body,
  });
  if (!response.ok)
    throw Error(
      `Cloudflare ${method} ${endpoint}: ${response.status} ${(await response.text()).slice(0, 500)}`,
    );
  return response;
}
const Envelope = z.looseObject({ success: z.boolean().optional(), errors: z.json().optional(), result: z.json().optional() });
export async function jsonApi<T>(endpoint: string, schema: z.ZodType<T>, options?: ApiOptions): Promise<T> {
  const result = Envelope.parse(await (await api(endpoint, options)).json());
  if (!result.success) throw Error(JSON.stringify(result.errors));
  return schema.parse(result.result);
}
const Buckets = z.looseObject({ buckets: z.array(z.looseObject({ name: z.string() })) });
const Domain = z.looseObject({ hostname: z.string().optional(), service: z.string().optional() });
async function main() {
  const command = process.argv[2];
  if (command === "bucket") {
    const current = await jsonApi(`accounts/${accountId}/r2/buckets`, Buckets);
    if (current.buckets.some((x) => x.name === bucket)) {
      console.log(JSON.stringify({ bucket, existing: true }));
      return;
    }
    console.log(
      JSON.stringify(
        await jsonApi(`accounts/${accountId}/r2/buckets`, z.json(), {
          method: "POST",
          body: JSON.stringify({ name: bucket }),
        }),
      ),
    );
  } else if (command === "domain") {
    const records = await jsonApi(`zones/${zoneId}/dns_records?name=${hostname}`, z.array(z.json()));
    const domains = await jsonApi(`accounts/${accountId}/workers/domains`, z.array(Domain));
    const existing = domains.find((x) => x.hostname === hostname);
    if (existing) {
      if (existing.service !== worker) throw Error("DOMAIN_COLLISION");
      console.log(JSON.stringify(existing));
      return;
    }
    if (records.length) throw Error("DNS_COLLISION");
    console.log(
      JSON.stringify(
        await jsonApi(`accounts/${accountId}/workers/domains`, z.json(), {
          method: "PUT",
          body: JSON.stringify({
            hostname,
            service: worker,
            environment: "production",
            zone_id: zoneId,
          }),
        }),
      ),
    );
  } else throw Error("Use bucket or domain");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
