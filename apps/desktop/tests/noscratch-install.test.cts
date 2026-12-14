import { test, type TestContext } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { z } from "zod";
import { isRecord } from "./helpers/transpiled-module.cjs";

// Tooling sources are directly-run ESM (.mts); a .cts test loads them at run time and checks
// the members it uses instead of importing their types into this CommonJS program.
const installTerminalModule = "../install-terminal.mts";
const runtimeBuildModule = "../../../tooling/local-runtime/build.mts";

interface InstallOptions {
  target: string;
  legacyTarget: string;
  stage: string;
  backup: string;
  profile: string;
  artifact: string;
  run: (file: string) => string;
  packageApp: () => Promise<{ bundleHash: string }>;
  activateRuntime: () => Promise<{ status: string; backup: string }>;
  recoverRuntime: () => Promise<void>;
  fileSystem: typeof fs;
}
function isInstallModule(value: unknown): value is { installTerminal: (options: InstallOptions) => Promise<unknown> } {
  return isRecord(value) && typeof value.installTerminal === "function";
}
function isRuntimeBuild(value: unknown): value is { inventory: (directory: string) => Promise<unknown>; hash: (bytes: string) => unknown } {
  return isRecord(value) && typeof value.inventory === "function" && typeof value.hash === "function";
}
async function loadInstaller() {
  const loaded: unknown = await import(installTerminalModule);
  if (!isInstallModule(loaded)) throw new TypeError("install-terminal.mts must export installTerminal");
  return loaded;
}
const InstallResult = z.object({ migratedFrom: z.string().nullable().optional() });

interface SetupOptions {
  busy?: boolean | "Noscratch";
  duplicate?: boolean;
  badIdentity?: boolean;
  failSwap?: boolean;
}
async function setup(t: TestContext, { busy = false, duplicate = false, badIdentity = false, failSwap = false }: SetupOptions = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "noscratch-install-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = path.join(root, "Noscratch.app"),
    legacyTarget = path.join(root, "Slack Terminal.app"),
    stage = path.join(root, "stage.app"),
    backup = path.join(root, "backup.app");
  await fs.mkdir(legacyTarget);
  await fs.writeFile(path.join(legacyTarget, "old"), "preserved");
  if (duplicate) await fs.mkdir(target);
  let activated = 0,
    recovered = 0;
  const options: InstallOptions = {
    target,
    legacyTarget,
    stage,
    backup,
    profile: path.join(root, "profile"),
    artifact: path.join(root, "artifact"),
    run: (file) =>
      file === "/bin/ps"
        ? busy
          ? busy === "Noscratch"
            ? target + "/Contents/MacOS/Noscratch\n"
            : legacyTarget + "/Contents/MacOS/Electron\n"
          : ""
        : file === "/usr/bin/plutil"
          ? badIdentity
            ? "com.other.app"
            : "com.nowly.slack-terminal"
          : "",
    packageApp: async () => {
      await fs.mkdir(stage);
      await fs.writeFile(path.join(stage, "new"), "new");
      const build: unknown = await import(runtimeBuildModule);
      if (!isRuntimeBuild(build)) throw new TypeError("local-runtime build.mts must export inventory and hash");
      const { inventory, hash } = build;
      return { bundleHash: z.string().parse(hash(JSON.stringify(await inventory(stage)))) };
    },
    activateRuntime: async () => {
      activated++;
      return { status: "active", backup: "runtime-backup" };
    },
    recoverRuntime: async () => {
      recovered++;
    },
    fileSystem: {
      ...fs,
      rename: async (from, to) => {
        if (failSwap && from === stage && to === target) throw Error("swap failure");
        return fs.rename(from, to);
      },
    },
  };
  return { root, target, legacyTarget, backup, options, counts: () => ({ activated, recovered }) };
}
test("Noscratch installer migrates owned old bundle and preserves its backup", async (t) => {
  const f = await setup(t);
  const { installTerminal } = await loadInstaller();
  const result = InstallResult.parse(await installTerminal(f.options));
  assert.equal(result.migratedFrom, f.legacyTarget);
  assert.equal(await fs.readFile(path.join(f.backup, "old"), "utf8"), "preserved");
  await assert.rejects(fs.access(f.legacyTarget), { code: "ENOENT" });
  assert.equal(await fs.readFile(path.join(f.target, "new"), "utf8"), "new");
});
test("busy legacy app, duplicate paths and unrelated bundle all fail before runtime activation", async (t) => {
  const cases: SetupOptions[] = [{ busy: true }, { busy: "Noscratch" }, { duplicate: true }, { badIdentity: true }];
  for (const options of cases) {
    const f = await setup(t, options);
    const { installTerminal } = await loadInstaller();
    await assert.rejects(installTerminal(f.options));
    assert.equal(f.counts().activated, 0);
    assert.equal(await fs.readFile(path.join(f.legacyTarget, "old"), "utf8"), "preserved");
  }
});
test("failed Noscratch swap restores the original legacy filename and runtime snapshot", async (t) => {
  const f = await setup(t, { failSwap: true });
  const { installTerminal } = await loadInstaller();
  await assert.rejects(installTerminal(f.options), /swap failure/);
  assert.equal(await fs.readFile(path.join(f.legacyTarget, "old"), "utf8"), "preserved");
  await assert.rejects(fs.access(f.target), { code: "ENOENT" });
  assert.equal(f.counts().recovered, 1);
});
