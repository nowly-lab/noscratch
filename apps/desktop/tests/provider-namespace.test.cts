import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vm from "node:vm";
import { execFileSync } from "node:child_process";
import { z } from "zod";
import { isRecord } from "./helpers/transpiled-module.cjs";

const root = path.resolve(__dirname, "../../..");
interface SlackTerminalProviders {
  execute(request: { tool: string; arguments: Record<string, unknown> }): Promise<unknown>;
}
function isSlackTerminalProviders(value: unknown): value is SlackTerminalProviders {
  return isRecord(value) && typeof value.execute === "function";
}
const PackageManifest = z.object({ dependencies: z.record(z.string(), z.string()).optional(), devDependencies: z.record(z.string(), z.string()).optional() });
const Catalog = z.object({ tools: z.array(z.unknown()) });

test("owned provider adapter leaves personal browser plugin registry untouched", async () => {
  execFileSync(process.execPath, [path.join(root, "packages/slack-terminal-providers/build.mts")]);
  const personal = { adapters: { slack: { tools: ["personal"] } } };
  const sandbox: Record<string, unknown> = { __openTabs: personal, console, URL, URLSearchParams, TextEncoder, AbortSignal, setTimeout, clearTimeout };
  const page = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, "packages/slack-terminal-providers/dist/adapter.js"), "utf8"), page);
  assert.equal(sandbox.__openTabs, personal);
  const providers = sandbox.SlackTerminalProviders;
  assert.equal(isRecord(providers) && typeof providers.execute, "function");
  if (!isSlackTerminalProviders(providers)) throw new TypeError("SlackTerminalProviders global missing");
  await assert.rejects(providers.execute({ tool: "browser__evaluate", arguments: {} }), /CAPABILITY_UNAVAILABLE/);
  await assert.rejects(providers.execute({ tool: "gmail__save_draft", arguments: {} }), /CAPABILITY_UNAVAILABLE/);
  await assert.rejects(providers.execute({ tool: "gmail__send_message", arguments: {} }), (error: unknown) => isRecord(error) && typeof error.message === "string" && !/CAPABILITY_UNAVAILABLE/.test(error.message));
  await assert.rejects(providers.execute({ tool: "slack__read_thread", arguments: { script: "forbidden" } }));
  assert.deepEqual(personal.adapters.slack.tools, ["personal"]);
});
test("product providers have no framework dependencies and compile without framework tools", () => {
  const pkg = PackageManifest.parse(JSON.parse(fs.readFileSync(path.join(root, "packages/slack-terminal-providers/package.json"), "utf8")));
  assert.equal(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).some(name => name.startsWith("@opentabs-dev/")), false);
  for (const file of ["packages/slack-terminal-providers/build.mts", "apps/desktop/build-terminal-extension.mts"])
    assert.doesNotMatch(fs.readFileSync(path.join(root, file), "utf8"), /tooling\/browser-build|tooling\/plugin-tools|@opentabs-dev/);
  const catalog = Catalog.parse(JSON.parse(fs.readFileSync(path.join(root, "packages/slack-terminal-providers/dist/catalog.json"), "utf8")));
  assert.equal(catalog.tools.length, 17);
});
