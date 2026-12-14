import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { execFileSync } from "node:child_process";
import { isRecord } from "./helpers/transpiled-module.cjs";

// package-terminal.mts is directly-run ESM tooling; it is imported at run time and shape-checked.
interface PackageTerminalModule {
  configureMainExecutable(bundle: string): Promise<void>;
}
function isPackageTerminalModule(value: unknown): value is PackageTerminalModule {
  return isRecord(value) && typeof value.configureMainExecutable === "function";
}
const packageTerminalModule = "../package-terminal.mts";

test("packaged executable and CFBundleExecutable use product identity, not vanilla Electron", async t => {
  const loaded: unknown = await import(packageTerminalModule);
  if (!isPackageTerminalModule(loaded)) throw new TypeError("package-terminal exports changed");
  const { configureMainExecutable } = loaded;
  const bundle = await fs.mkdtemp(path.join(os.tmpdir(), "noscratch-identity-"));
  t.after(() => fs.rm(bundle, { recursive: true, force: true }));
  await fs.mkdir(path.join(bundle, "Contents/MacOS"), { recursive: true });
  await fs.writeFile(path.join(bundle, "Contents/MacOS/Electron"), "owned executable", { mode: 0o755 });
  await fs.writeFile(
    path.join(bundle, "Contents/Info.plist"),
    '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>LSUIElement</key><true/><key>CFBundleExecutable</key><string>Electron</string><key>CFBundleIdentifier</key><string>com.nowly.slack-terminal</string></dict></plist>',
  );
  await configureMainExecutable(bundle);
  assert.equal(execFileSync("/usr/bin/plutil", ["-extract", "LSUIElement", "raw", path.join(bundle, "Contents/Info.plist")], { encoding: "utf8" }).trim(), "false");
  const executable = execFileSync("/usr/bin/plutil", ["-extract", "CFBundleExecutable", "raw", path.join(bundle, "Contents/Info.plist")], { encoding: "utf8" }).trim();
  assert.equal(executable, "Noscratch");
  assert.equal(await fs.readFile(path.join(bundle, "Contents/MacOS", executable), "utf8"), "owned executable");
  assert.ok((await fs.stat(path.join(bundle, "Contents/MacOS", executable))).mode & 0o111);
  await assert.rejects(fs.access(path.join(bundle, "Contents/MacOS/Electron")), { code: "ENOENT" });
  assert.equal(execFileSync("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", path.join(bundle, "Contents/Info.plist")], { encoding: "utf8" }).trim(), "com.nowly.slack-terminal");
});
