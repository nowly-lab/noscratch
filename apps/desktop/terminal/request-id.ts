// getRandomValues is available on local-network HTTP origins where randomUUID is not.
export function requestId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}
