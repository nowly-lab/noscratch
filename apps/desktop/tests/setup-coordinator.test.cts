import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as path from "node:path";
import ts from "typescript";
import { z } from "zod";
import { defaultPreferences, type ReplyPreferences } from "@slack-terminal/runtime/reply-preferences";
import { isRecord, loadTranspiled } from "./helpers/transpiled-module.cjs";

// Mirrors createSetupCoordinator's dependency and sender types in browser-extension/terminal/setup.ts.
interface SetupTab {
  id?: number;
  url?: string;
}
interface SetupDeps {
  extensionId: string;
  popupUrl: string;
  onboardingUrl: string;
  read: () => Promise<{ ok: true; value: Readiness }>;
  tabs: { query: () => Promise<SetupTab[]>; create: (url: string) => Promise<void>; update: (id: number, url?: string) => Promise<void> };
}
interface SetupSender {
  id?: string;
  url?: string;
  frameId?: number;
  tab?: { id?: number };
}
interface SetupCoordinator {
  installed(details: { reason: string }): Promise<unknown>;
  handle(message: { type: string }, sender: SetupSender): Promise<unknown>;
}
function isSetupModule(value: unknown): value is { createSetupCoordinator: (deps: SetupDeps) => unknown } {
  return isRecord(value) && typeof value.createSetupCoordinator === "function";
}
function isSetupCoordinator(value: unknown): value is SetupCoordinator {
  return isRecord(value) && typeof value.installed === "function" && typeof value.handle === "function";
}
function load(): { createSetupCoordinator(deps: SetupDeps): SetupCoordinator } {
  const base = path.resolve(__dirname, "../../browser-extension/terminal");
  function compiled(name: string): unknown {
    return loadTranspiled(path.join(base, name + ".ts"), { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, (s, orig) =>
      s === "./setup-state.js" ? compiled("setup-state") : orig(s),
    );
  }
  const loaded = compiled("setup");
  if (!isSetupModule(loaded)) throw new TypeError("setup.ts must export createSetupCoordinator");
  return {
    createSetupCoordinator(deps) {
      const coordinator = loaded.createSetupCoordinator(deps);
      if (!isSetupCoordinator(coordinator)) throw new TypeError("createSetupCoordinator returned an unexpected shape");
      return coordinator;
    },
  };
}
const SetupResult = z.object({ status: z.string().optional(), code: z.string().optional(), error: z.string().optional() });
async function result(pending: Promise<unknown>) {
  return SetupResult.parse(await pending);
}
const page = { id: "owned", url: "https://app.slack.com/client/T123/C123", frameId: 0, tab: { id: 7 } };
interface Readiness {
  provider: string;
  preferences: ReplyPreferences;
  engine: { llm: string; state: string; code: string | null };
}
function fixture() {
  const value: Readiness = { provider: "slack", preferences: defaultPreferences(), engine: { llm: "claude", state: "ready", code: null } };
  const tabs: SetupTab[] = [];
  let created = 0,
    updated = 0,
    reads = 0;
  const deps: SetupDeps = {
    extensionId: "owned",
    popupUrl: "chrome-extension://owned/popup.html",
    onboardingUrl: "chrome-extension://owned/onboarding.html",
    read: async () => {
      reads++;
      return { ok: true, value };
    },
    tabs: {
      query: async () => tabs,
      create: async (url) => {
        created++;
        tabs.push({ id: 1, url });
      },
      update: async (_id, url) => {
        updated++;
        if (url) {
          const first = tabs[0];
          if (!first) throw new TypeError("no setup tab to update");
          first.url = url;
        }
      },
    },
  };
  return {
    deps,
    value,
    get stats() {
      return { created, updated, reads };
    },
  };
}
test("fresh install opens one setup tab, updates do not interrupt and incomplete reply reuses it", async () => {
  const h = fixture(),
    s = load().createSetupCoordinator(h.deps);
  await s.installed({ reason: "update" });
  assert.equal(h.stats.created, 0);
  await s.installed({ reason: "install" });
  const r = await result(s.handle({ type: "setup:reply" }, page));
  assert.equal(r.code, "SETUP_REQUIRED");
  assert.equal(h.stats.created, 1);
  assert.equal(h.stats.updated, 1);
});
test("complete preferences and ready engine allow reply without opening setup; missing login blocks", async () => {
  const h = fixture(),
    s = load().createSetupCoordinator(h.deps);
  h.value.preferences.completed = { llm: true, cwd: true, roles: true };
  assert.equal((await result(s.handle({ type: "setup:reply" }, page))).status, "ready");
  assert.equal(h.stats.created, 0);
  h.value.engine = { llm: "claude", state: "login_required", code: "CLAUDE_LOGIN_REQUIRED" };
  assert.equal((await result(s.handle({ type: "setup:reply" }, page))).code, "CLAUDE_LOGIN_REQUIRED");
  assert.equal(h.stats.created, 1);
});
test("native unavailable gives Mac launch instructions; untrusted page never reaches native", async () => {
  const h = fixture(),
    s = load().createSetupCoordinator(h.deps);
  h.deps.read = async () => {
    throw Error("PRIVATE_TOKEN");
  };
  const r = SetupResult.extend({ error: z.string() }).parse(await s.handle({ type: "setup:reply" }, page));
  assert.equal(r.code, "APP_REQUIRED");
  assert.match(r.error, /Noscratchを起動/);
  assert.doesNotMatch(r.error, /PRIVATE_TOKEN/);
  assert.equal(await s.handle({ type: "setup:reply" }, { ...page, url: "https://evil.test/" }), undefined);
});

test("an extension the app has not allowed yet gets the retry instructions, not the launch instructions", async () => {
  const h = fixture(),
    s = load().createSetupCoordinator(h.deps);
  h.deps.read = async () => {
    throw Error("EXTENSION_NOT_ALLOWED");
  };
  const r = SetupResult.extend({ error: z.string() }).parse(await s.handle({ type: "setup:reply" }, page));
  assert.equal(r.code, "EXTENSION_NOT_ALLOWED");
  assert.match(r.error, /10秒ほど待って/);
  assert.doesNotMatch(r.error, /Noscratchを起動/);
});
test("unselected cwd is optional while explicit cwd still needs confirmation", async () => {
  const h = fixture(),
    s = load().createSetupCoordinator(h.deps);
  h.value.preferences.completed = { llm: true, cwd: false, roles: true };
  assert.equal((await result(s.handle({ type: "setup:reply" }, page))).status, "ready");
  assert.equal(h.stats.created, 0);
  h.value.preferences.cwd = "/private/fixture";
  assert.equal((await result(s.handle({ type: "setup:reply" }, page))).code, "SETUP_REQUIRED");
});
