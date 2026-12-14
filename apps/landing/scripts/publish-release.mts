import fs from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { prepareRelease } from "../src/publish.ts";
import { createReleaseStore } from "./release-store.mts";
import { promoteRelease } from "../src/promotion.ts";
const directory = path.resolve(process.argv[2] || "");
if (!process.argv[2]) throw Error("RELEASE_DIRECTORY_REQUIRED");
const prepared = await prepareRelease(directory);
// Only publish artifacts after the actual local release gate has succeeded.
const app = path.resolve(directory, "../Noscratch.app");
execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
execFileSync("/usr/sbin/spctl", ["--assess", "--type", "execute", app]);
const dmg = prepared.files.find((f) => f.file.endsWith(".dmg"));
if (!dmg) throw Error("INVALID_RELEASE_METADATA");
execFileSync("/usr/bin/xcrun", ["stapler", "validate", dmg.file], { stdio: "inherit" });
execFileSync("/usr/sbin/spctl", [
  "--assess",
  "--type",
  "open",
  "--context",
  "context:primary-signature",
  dmg.file,
]);
const store = await createReleaseStore();
await promoteRelease(
  store,
  prepared.release,
  prepared.manifest,
  await Promise.all(
    prepared.files.map(async (file) => ({ key: file.key, body: await fs.readFile(file.file) })),
  ),
);
console.log(
  JSON.stringify({
    published: true,
    version: prepared.release.version,
    origin: "https://noscratch.nowly.co.jp",
  }),
);
