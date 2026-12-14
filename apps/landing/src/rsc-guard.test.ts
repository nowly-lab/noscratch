import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { assertPatchedRsc } from "./rsc-guard.ts";

// Each copy of the react-server-dom-webpack server decoder (decodeReply) has "Already initialized typed array."
// twice; the CVE-2026-126187 fix (19.3.1 / 19.2.9) adds "Cannot transport a detached buffer" once. The 19.3.0 copy
// vendored by @vitejs/plugin-rsc 0.5.37 has the first and not the second.
const decoder = 'throw Error("Already initialized typed array.");throw Error("Already initialized typed array.");';
const patched = decoder + 'throw Error("Cannot transport a detached buffer. x")';
const vulnerable = decoder;
const require = createRequire(import.meta.url);
const clientOnly = 'if(k.startsWith("$ACTION_REF_")){}';

function withServer(files: Record<string, string>, run: (dir: string) => void) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "rsc-guard-"));
  try {
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      writeFileSync(path.join(dir, name), body);
    }
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("accepts a server build whose every RSC server decoder is the patched release", () => {
  withServer({ "ssr/index.js": patched, "_next/static/framework.js": patched, "index.js": "plain", "_next/static/client.js": clientOnly }, (dir) => {
    assert.deepEqual(assertPatchedRsc(dir).decoders.sort(), ["_next/static/framework.js", "ssr/index.js"]);
  });
});

test("rejects a server build that bundles an unpatched RSC server decoder next to a patched one", () => {
  withServer({ "ssr/index.js": patched, "_next/static/framework.mjs": vulnerable }, (dir) => {
    assert.throws(() => assertPatchedRsc(dir), /Unpatched.*framework\.mjs/);
  });
});

test("rejects a server build with no RSC server decoder, even when the client decoder is present", () => {
  withServer({ "index.js": "plain", "_next/static/client.js": clientOnly }, (dir) => {
    assert.throws(() => assertPatchedRsc(dir), /No React Server Components server decoder/);
  });
});

test("rejects a chunk where a vulnerable copy is bundled together with a patched copy", () => {
  withServer({ "_next/static/framework.js": patched + vulnerable }, (dir) => {
    assert.throws(() => assertPatchedRsc(dir), /Unpatched.*framework\.js/);
  });
});

test("accepts the installed react-server-dom-webpack edge and node server builds", () => {
  const cjs = path.join(path.dirname(require.resolve("react-server-dom-webpack/package.json")), "cjs");
  const names = ["edge", "node"].flatMap((target) => ["production", "development"].map((mode) => `react-server-dom-webpack-server.${target}.${mode}.js`));
  withServer(Object.fromEntries(names.map((name) => [name, readFileSync(path.join(cjs, name), "utf8")])), (dir) => {
    assert.deepEqual(assertPatchedRsc(dir).decoders.sort(), names.sort());
  });
});

test("ignores source maps, which quote the original source", () => {
  withServer({ "index.js": patched, "index.js.map": vulnerable }, (dir) => {
    assert.deepEqual(assertPatchedRsc(dir).decoders, ["index.js"]);
  });
});
