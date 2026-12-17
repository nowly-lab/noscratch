import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import type { build as esbuildBuild } from "esbuild";
import { z } from "zod";
import { readProductVersion } from "./product-metadata.mts";
const source = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(source, "../..");
const extension = path.join(root, "apps/browser-extension/terminal");
const out = path.join(root, ".dwarf/terminal/extension");
// The extension has no terminal page: chips under messages talk to the background only.
await fs.rm(out, { recursive: true, force: true });
await fs.mkdir(path.join(out,'icons'),{recursive:true});
for(const size of [16,32,48,128])await fs.copyFile(path.join(source,'assets',`icon-${size}.png`),path.join(out,'icons',`icon-${size}.png`));
// Shared emit step (prunes stale emitted output, then compiles with the package-local tsc).
execFileSync(process.execPath, [path.join(root,'tooling/typescript/emit.mts'),path.join(extension,'tsconfig.content-scripts.json')],{cwd:root,stdio:'inherit'});
// The checked helper is CommonJS emitted from content-scripts.cts; tooling programs cannot
// import a .cts source, so its emitted module is loaded at run time and shape-checked.
const ContentScriptEntry = z.object({ matches: z.array(z.string()).readonly(), js: z.array(z.string()).readonly(), run_at: z.literal("document_idle") });
const contentScripts = loadContentScripts(createRequire(import.meta.url)(path.join(extension, "content-scripts.cjs")));
const manifest = {
  manifest_version: 3,
  icons: {16:"icons/icon-16.png",32:"icons/icon-32.png",48:"icons/icon-48.png",128:"icons/icon-128.png"},
  name: "Noscratch — Local Mac",
  version: (await readProductVersion()).version,
  minimum_chrome_version: "116",
  side_panel: { default_path: "popup.html" },
  permissions: ["sidePanel", "nativeMessaging", "storage", "scripting", "tabs", "offscreen", "alarms", "contextMenus"],
  description: "Reply in Slack, Chatwork, Gmail, X and Teams with the LLM running in your local Noscratch Mac app.",
  action: { default_title: "Noscratch — 接続とツール" },
  background: { service_worker: "background.js", type: "module" },
  host_permissions: ["http://127.0.0.1/*", "https://app.slack.com/*", "https://www.chatwork.com/*", "https://chatwork.com/*", "https://mail.google.com/*", "https://x.com/*", "https://teams.live.com/*"],
  content_scripts: contentScripts.contentScriptManifest,
  content_security_policy: {
    extension_pages:
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://127.0.0.1:*; img-src 'self' data:; object-src 'none'; base-uri 'none'",
  },
};
await fs.writeFile(path.join(out, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
await contentScripts.writeContentScripts(out);
execFileSync(process.execPath, [path.join(root,'tooling/typescript/emit.mts'),path.join(extension,'tsconfig.json')],{cwd:root,stdio:'inherit'});
execFileSync(process.execPath, [path.join(root,'packages/slack-terminal-providers/build.mts')],{cwd:root,stdio:'inherit'});
function isEsbuild(value: unknown): value is { build: typeof esbuildBuild } {
  return typeof value==='object'&&value!==null&&'build' in value&&typeof value.build==='function';
}
const esbuild: unknown = createRequire(path.join(root,'packages/slack-terminal-providers/package.json'))('esbuild');
if(!isEsbuild(esbuild))throw Error('esbuild unavailable');
const { build: bundle } = esbuild;
for(const [entry,file] of [['worker.ts','background.js'],['offscreen.ts','offscreen/index.js'],['popup.ts','popup.js'],['onboarding.ts','onboarding.js']])
  await bundle({entryPoints:[path.join(extension,entry)],outfile:path.join(out,file),bundle:true,platform:'browser',format:'esm',minify:true});
await fs.writeFile(path.join(out,'offscreen/offscreen.html'),'<!doctype html><html><head><meta charset="utf-8"><title>Noscratch connection</title></head><body><script type="module" src="index.js"></script></body></html>');
for(const file of ['popup.html','popup.css','onboarding.html','onboarding.css'])await fs.copyFile(path.join(extension,file),path.join(out,file));
await fs.copyFile(path.join(root,'packages/slack-terminal-providers/dist/catalog.json'),path.join(out,'tool-catalog.json'));
await fs.mkdir(path.join(out,'adapters'),{recursive:true});
await fs.copyFile(path.join(root,'packages/slack-terminal-providers/dist/adapter.js'),path.join(out,'adapters/providers.js'));
await fs.copyFile(path.join(root,'packages/slack-terminal-providers/dist/artifact.json'),path.join(out,'provider-artifacts.json'));
// No manifest.key (the Chrome Web Store rejects it): Chrome derives an unpacked ID from the folder path.
// The local runtime allows ~/Noscratch/Noscratch-Chrome and any unpacked Noscratch build it finds in Chrome (runtime extension-discovery).
console.log('Unpacked extension:',out,'— load it unpacked in Chrome; the running local service allows it within about 10 seconds');
function loadContentScripts(value: unknown): { contentScriptManifest: z.infer<typeof ContentScriptEntry>[]; writeContentScripts(outDir: string): Promise<void> } {
  if (typeof value !== "object" || value === null || !("writeContentScripts" in value) || !("contentScriptManifest" in value)) throw new Error("Invalid content-script helper");
  const write = value.writeContentScripts;
  if (typeof write !== "function") throw new Error("Invalid content-script helper");
  const contentScriptManifest = z.array(ContentScriptEntry).parse(value.contentScriptManifest);
  return { contentScriptManifest, writeContentScripts: async (outDir: string) => { await Reflect.apply(write, value, [outDir]); } };
}
