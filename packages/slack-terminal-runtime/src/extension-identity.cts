// Browser-safe endpoint check. The extension has no manifest.key, so its unpacked ID is
// path-derived; an extension page origin is the page running this code. The allowed-ID
// list for the local runtime lives in extension-origins (Node only).
export const isExtensionPageOrigin = (pageOrigin: string): boolean => /^chrome-extension:\/\/[a-p]{32}$/.test(pageOrigin);
export function validateEndpoint(value: string, pageOrigin: string): boolean {
  try {
    const endpoint = new URL(value);
    if (
      endpoint.protocol !== "ws:" ||
      endpoint.pathname !== "/terminal" ||
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      endpoint.hash
    )
      return false;
    if (isExtensionPageOrigin(pageOrigin))
      return endpoint.hostname === "127.0.0.1" && !!endpoint.port;
    const page = new URL(pageOrigin);
    return page.protocol === "http:" && endpoint.host === page.host;
  } catch {
    return false;
  }
}
