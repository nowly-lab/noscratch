import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// Every React Server Components server decoder bundled into the Worker must carry the CVE-2026-126187 fix
// (react-server-dom-webpack 19.3.1 / 19.2.9). @vitejs/plugin-rsc ships its own vendored copy (19.3.0 in 0.5.37),
// so the lockfile alone does not prove which copy the Worker runs.
// Each edge/node server decoder copy contains the decoder marker twice and, when fixed, the patched marker once.
// Counting both catches a vulnerable copy bundled into the same chunk as a fixed one. The production
// server.browser build uses numeric error codes and carries neither marker; workerd resolves server.edge.
const decoderMarker = "Already initialized typed array.";
const decoderMarkersPerCopy = 2;
const patchedMarker = "Cannot transport a detached buffer";

const count = (body: string, marker: string) => body.split(marker).length - 1;

export function assertPatchedRsc(serverDir: string): { decoders: string[] } {
  const files = readdirSync(serverDir, { recursive: true, encoding: "utf8" }).filter((name) => /\.[cm]?js$/.test(name));
  const decoders: string[] = [];
  const unpatched: string[] = [];
  for (const name of files) {
    const body = readFileSync(path.join(serverDir, name), "utf8");
    const markers = count(body, decoderMarker);
    if (markers === 0) continue;
    decoders.push(name);
    if (count(body, patchedMarker) * decoderMarkersPerCopy < markers) unpatched.push(name);
  }
  if (decoders.length === 0) throw Error(`No React Server Components server decoder found in ${serverDir}`);
  if (unpatched.length > 0)
    throw Error(`Unpatched React Server Components decoder (needs react-server-dom-webpack >= 19.3.1 / 19.2.9, CVE-2026-126187): ${unpatched.join(", ")}`);
  return { decoders };
}
