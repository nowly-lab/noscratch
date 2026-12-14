import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { z } from "zod";
import { isRecord } from "./helpers/transpiled-module.cjs";

// Release tooling is directly-run ESM (.mts) that this CommonJS program cannot import statically;
// it is loaded at run time and every member used here is shape-checked and its results parsed.
type ReleaseProduct = { version: string; buildNumber: number };
interface ReleaseConfigModule {
  releaseInputs(options: { env: NodeJS.ProcessEnv; product: ReleaseProduct }): unknown;
}
interface LocalRuntimeBuildModule {
  inventory(directory: string): Promise<unknown>;
  hash(bytes: string | Buffer): unknown;
  verifyArtifact(artifact: string): Promise<unknown>;
}
interface ReleaseSealModule {
  signRuntimePayload(options: { artifact: string; sign: (file: string) => Promise<unknown> }): Promise<unknown>;
}
function isReleaseConfigModule(value: unknown): value is ReleaseConfigModule {
  return isRecord(value) && typeof value.releaseInputs === "function";
}
function isLocalRuntimeBuildModule(value: unknown): value is LocalRuntimeBuildModule {
  return isRecord(value) && typeof value.inventory === "function" && typeof value.hash === "function" && typeof value.verifyArtifact === "function";
}
function isReleaseSealModule(value: unknown): value is ReleaseSealModule {
  return isRecord(value) && typeof value.signRuntimePayload === "function";
}
async function importChecked<T>(specifier: string, guard: (value: unknown) => value is T): Promise<T> {
  const loaded: unknown = await import(specifier);
  if (!guard(loaded)) throw new TypeError(`${specifier} exports changed`);
  return loaded;
}
const ReleaseInputs = z.object({ config: z.object({ mode: z.string() }) });
const RuntimeManifest = z.object({ runtimeHash: z.string() });
const RuntimeNotice = z.object({ node: z.object({ sha256: z.string() }) });
const releaseConfigModule = "../release/config.mts", localRuntimeBuildModule = "../../../tooling/local-runtime/build.mts", releaseSealModule = "../release/seal.mts";

test("release preflight requires product feed, real signing identity and notary; no implicit publishing", async () => {
  const { releaseInputs } = await importChecked(releaseConfigModule, isReleaseConfigModule);
  const product = { version: "0.5.0", buildNumber: 5 };
  assert.throws(() => releaseInputs({ env: {}, product }));
  const env = { SLACK_TERMINAL_UPDATE_FEED_URL: "https://example.com/releases/", SLACK_TERMINAL_SIGN_IDENTITY: "Developer ID Application: Fixture (0123456789)", SLACK_TERMINAL_NOTARY_PROFILE: "product-release" };
  assert.equal(ReleaseInputs.parse(releaseInputs({ env, product })).config.mode, "release");
  assert.throws(() => releaseInputs({ env: { ...env, SLACK_TERMINAL_UPDATE_FEED_URL: "http://example.com" }, product }));
  assert.throws(() => releaseInputs({ env: { ...env, SLACK_TERMINAL_NOTARY_PROFILE: "" }, product }));
  assert.throws(() => releaseInputs({ env, product: { ...product, buildNumber: 1.5 } }));
});
test("payload signing occurs before final inventory seal and Node notice hash", async t => {
  const { inventory, hash, verifyArtifact } = await importChecked(localRuntimeBuildModule, isLocalRuntimeBuildModule), { signRuntimePayload } = await importChecked(releaseSealModule, isReleaseSealModule);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sign-runtime-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, "bin"));
  await fs.mkdir(path.join(root, "notices"));
  await fs.writeFile(path.join(root, "bin/node"), Buffer.from("cffaedfe01020304", "hex"));
  await fs.writeFile(path.join(root, "notices/inventory.json"), JSON.stringify({ node: { sha256: "before" } }));
  const files = await inventory(root);
  await fs.writeFile(path.join(root, "artifact.json"), JSON.stringify({ protocolVersion: 2, version: "0.5.0", runtimeHash: hash(JSON.stringify(files)), files }));
  let signed = 0;
  const manifest = RuntimeManifest.parse(
    await signRuntimePayload({
      artifact: root,
      sign: async f => {
        signed++;
        await fs.appendFile(f, "signed");
      },
    }),
  );
  assert.equal(signed, 1);
  assert.equal(RuntimeManifest.parse(await verifyArtifact(root)).runtimeHash, manifest.runtimeHash);
  assert.equal(RuntimeNotice.parse(JSON.parse(await fs.readFile(path.join(root, "notices/inventory.json"), "utf8"))).node.sha256, hash(await fs.readFile(path.join(root, "bin/node"))));
});
