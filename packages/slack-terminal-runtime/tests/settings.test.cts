import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";
import { createSettings } from "../src/settings.cjs";
import { makeRuntime } from "./fixtures/runtime.cjs";
import type { Response } from "../src/types.cjs";
const SettingsVersion = z.looseObject({ version: z.number() });
const cwdOf = (r: Response): string | null => {
  if (r.ok && r.value && "cwd" in r.value) return r.value.cwd;
  throw Error("Expected a response with a working directory");
};
function fixture(t: TestContext) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "service-settings-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  return profile;
}
test("migration preserves v1 folder keys, real nowly value and credentials with an exact backup", (t) => {
  const profile = fixture(t),
    file = path.join(profile, "workspace-folders.json");
  const original = JSON.stringify(
    {
      version: 1,
      folders: {
        T0EXAMPLE1: {
          name: "nowly",
          path: "/Users/example/projects/orca",
        },
        CW123456: { name: "Chatwork", path: profile },
      },
    },
    null,
    2,
  );
  fs.writeFileSync(file, original);
  fs.writeFileSync(
    path.join(profile, "terminal-devices.json"),
    "existing-credential",
  );
  const settings = createSettings({ profile });
  assert.equal(
    settings.getWorkspace("T0EXAMPLE1")?.path,
    "/Users/example/projects/orca",
  );
  assert.equal(settings.getWorkspace("CW123456")?.provider, "chatwork");
  assert.equal(SettingsVersion.parse(JSON.parse(fs.readFileSync(file, "utf8"))).version, 2);
  assert.equal(fs.readFileSync(file + ".v1.bak", "utf8"), original);
  assert.equal(
    fs.readFileSync(path.join(profile, "terminal-devices.json"), "utf8"),
    "existing-credential",
  );
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  settings.setWorkspace("TNEW123", {
    name: "Other",
    path: profile,
    provider: "slack",
  });
  assert.equal(
    createSettings({ profile }).getWorkspace("TNEW123")?.path,
    profile,
  );
  assert.equal(fs.readFileSync(file + ".v1.bak", "utf8"), original);
});
test("corrupt JSON, symlink settings and provider collisions fail without overwriting", (t) => {
  const profile = fixture(t),
    file = path.join(profile, "workspace-folders.json");
  fs.writeFileSync(file, "broken");
  assert.throws(() => createSettings({ profile }), {
    code: "SETTINGS_INVALID",
  });
  assert.equal(fs.readFileSync(file, "utf8"), "broken");
  fs.unlinkSync(file);
  const outside = path.join(profile, "other");
  fs.writeFileSync(outside, "keep");
  fs.symlinkSync(outside, file);
  assert.throws(() => createSettings({ profile }), { code: "UNSAFE_PROFILE" });
  assert.equal(fs.readFileSync(outside, "utf8"), "keep");
  fs.unlinkSync(file);
  const settings = createSettings({ profile });
  settings.setWorkspace("T000001", {
    provider: "slack",
    name: "Slack",
    path: profile,
  });
  assert.throws(
    () =>
      settings.setWorkspace("T000001", {
        provider: "gmail",
        name: "Gmail",
        path: profile,
      }),
    { code: "SETTINGS_INVALID" },
  );
});
test("independent settings clients observe folder updates used by reply sessions", async (t) => {
  const profile = fixture(t);
  const a = path.join(profile, "a"),
    b = path.join(profile, "b");
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  const rt = await makeRuntime({
    profile,
    resolveCapture: async ({ context: c }) => ({
      target: {
        provider: "slack",
        workspaceId: c.workspaceId,
        connectionId: "browser",
        accountId: "user",
        conversationId: c.channelId ?? "",
        threadId: c.threadTs,
        messageId: c.messageTs,
      },
      credentialRef: "credential",
    }),
  });
  t.after(() => rt.stop());
  createSettings({ profile }).setWorkspace("T000001", {
    name: "Test",
    provider: "slack",
    path: b,
  });
  const ts = "1720000000.000001";
  const response = await rt.command("client", "reply-start", {
    requestId: "reply",
    issuedAt: 0,
    captureId: "capture",
    context: {
      workspaceId: "T000001",
      workspaceName: "Test",
      channelId: "C000001",
      messageTs: ts,
      threadTs: ts,
      messages: [{ ts, author: "A", text: "Hello" }],
      completeness: "complete",
      note: "",
    },
  });
  assert.equal(response.ok, true);
  assert.equal(cwdOf(response), fs.realpathSync(b));
});
