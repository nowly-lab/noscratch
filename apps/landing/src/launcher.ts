// The npx / curl launcher was retired on 2026-12-02. /run.sh still serves launcher/run.sh, which
// only prints where to download Noscratch: npx keeps the old package on every Mac that ran it, and
// its bin runs whatever /run.sh serves. /noscratch.tgz answers 410 Gone.
const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const methodNotAllowed = (): Response =>
  new Response(null, { status: 405, headers: { ...headers, Allow: "GET, HEAD" } });
const RETIRED = "Noscratch: この起動方法（npx / curl）は終了しました。https://noscratch.nowly.co.jp からアプリをダウンロードしてください。\n";

export function serveLauncher(request: Request, script: string): Response {
  if (!["GET", "HEAD"].includes(request.method)) return methodNotAllowed();
  return new Response(request.method === "HEAD" ? null : script, {
    headers: { ...headers, "Content-Type": "text/x-shellscript; charset=utf-8" },
  });
}

export function serveRetiredLauncherPackage(request: Request): Response {
  if (!["GET", "HEAD"].includes(request.method)) return methodNotAllowed();
  return new Response(request.method === "HEAD" ? null : RETIRED, {
    status: 410,
    headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" },
  });
}
