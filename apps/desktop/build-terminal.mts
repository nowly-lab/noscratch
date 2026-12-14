import fs from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { errorCode, readProductVersion } from "./product-metadata.mts";
const source = path.dirname(fileURLToPath(import.meta.url)),
  root = path.resolve(source, "../.."),
  out = path.join(root, ".dwarf/terminal/build");
// Emit the checked Electron main/preload/terminal CommonJS before bundling or copying it.
// The shared emit step first removes emitted files whose source was renamed or deleted.
execFileSync(process.execPath, [path.join(root, "tooling/typescript/emit.mts"), path.join(source, "tsconfig.node.json")], { stdio: "inherit" });
await fs.mkdir(out, { recursive: true });
// The retired desktop sandbox must not linger in an incrementally rebuilt output.
for (const name of ["contracts.cjs", "settings.cjs", "identity-client.cjs", "ipc.cjs"])
  await fs.rm(path.join(out, name), { force: true });
const product = await readProductVersion();
await fs.writeFile(path.join(out,"release-config.json"),JSON.stringify({version:1,mode:"development",appVersion:product.version,feedUrl:null,storeUrl:null}));
await build({
  configFile: false,
  root: source,
  publicDir: false,
  build: {
    outDir: out,
    emptyOutDir: false,
    minify: true,
    lib: {
      entry: path.join(source, "terminal/entry.tsx"),
      name: "Noscratch",
      formats: ["iife"],
      fileName: () => "renderer.js",
      cssFileName: "style",
    },
    rolldownOptions: { output: { inlineDynamicImports: true } },
  },
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
});
// Generated JavaScript only: the built app never contains TypeScript sources.
for (const name of [
  "main.cjs",
  "preload.cjs",
  "packaged-entry.cjs",
])
  await fs.copyFile(path.join(source, name), path.join(out, name));
await fs.mkdir(path.join(out, "terminal"), { recursive: true });
for (const name of [
  "desktop.cjs",
  "startup.cjs",
  "service-client.cjs",
  "updater.cjs",
  "bootstrap.cjs",
  "native-updates.cjs",
  "native-host.cjs",
  "reveal.cjs",
  "tray-activity.cjs",
  "window-state.cjs",
  "ORCA-LICENSE.txt",
])
  await fs.copyFile(path.join(source, "terminal", name), path.join(out, "terminal", name));
await fs.writeFile(
  path.join(out, "index.html"),
  '<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\'; style-src \'self\' \'unsafe-inline\'; connect-src \'self\'; img-src \'self\' data:; base-uri \'none\'"><title>Noscratch</title><link rel="stylesheet" href="style.css"></head><body><div id="root"></div><script src="renderer.js"></script></body></html>',
);
// Worktree-local module lookup only; no upstream/shared runtime dependency.
const modules = path.join(out, "node_modules");
try {
  await fs.symlink(path.join(source, "node_modules"), modules, "dir");
} catch (e) {
  if (errorCode(e) !== "EEXIST") throw e;
  const actual = await fs.realpath(modules);
  if (actual !== (await fs.realpath(path.join(source, "node_modules"))))
    throw Error("Foreign runtime modules");
}
console.log("Built independent terminal:", out);
