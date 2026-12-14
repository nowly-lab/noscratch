import { test } from "node:test";
import assert from "node:assert/strict";
import { createServiceBrowser } from "../src/browser-provider.cjs";

const BRIDGE = "/checkout/packages/slack-terminal-runtime/src/browser-bridge.cjs";
type Call = { kind: "packaged" | "development"; options: unknown };
function harness(env: NodeJS.ProcessEnv) {
  const calls: Call[] = [];
  const result = createServiceBrowser({
    profile: "/checkout/.dwarf/terminal/profile",
    env,
    nodePath: "/node/bin/node",
    resolveBridge: () => BRIDGE,
    createPackaged: (options) => (calls.push({ kind: "packaged", options }), null),
    createSupervisor: (options) => (calls.push({ kind: "development", options }), null),
    hasInstallRecord: () => false,
  });
  return { calls, result };
}

test("development mode runs the checkout's own browser bridge", () => {
  const { calls } = harness({ NOSCRATCH_DEV_BROWSER_BRIDGE: "1", NOSCRATCH_OFFLINE: "1" });
  assert.deepEqual(calls, [{ kind: "development", options: { entrypoint: BRIDGE, nodePath: "/node/bin/node", profile: "/checkout/.dwarf/terminal/profile" } }]);
});

test("without development mode the installed bridge record is used", () => {
  assert.deepEqual(harness({}).calls.map((call) => call.kind), ["packaged"]);
});

test("the development bridge needs offline mode", () => {
  assert.deepEqual(harness({ NOSCRATCH_DEV_BROWSER_BRIDGE: "1" }).calls.map((call) => call.kind), ["packaged"]);
});

test("the installed Electron app never runs the checkout bridge", () => {
  assert.deepEqual(harness({ NOSCRATCH_DEV_BROWSER_BRIDGE: "1", NOSCRATCH_OFFLINE: "1", SLACK_TERMINAL_INSTALLED: "1" }).calls.map((call) => call.kind), ["packaged"]);
});

test("a profile with install records never runs the checkout bridge", () => {
  const calls: string[] = [];
  createServiceBrowser({
    profile: "/installed/profile",
    env: { NOSCRATCH_DEV_BROWSER_BRIDGE: "1", NOSCRATCH_OFFLINE: "1" },
    hasInstallRecord: () => true,
    resolveBridge: () => BRIDGE,
    createPackaged: () => (calls.push("packaged"), null),
    createSupervisor: () => (calls.push("development"), null),
  });
  assert.deepEqual(calls, ["packaged"]);
});
