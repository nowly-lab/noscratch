import { test, type TestContext } from "node:test";
import * as assert from "node:assert/strict";
import * as path from "node:path";
import ts from "typescript";
import { z } from "zod";
import type { Window as HappyWindow } from "happy-dom";
import { Preferences, defaultPreferences } from "@slack-terminal/runtime/reply-preferences";
import { isRecord, loadTranspiled } from "./helpers/transpiled-module.cjs";
import { replaceGlobal } from "./helpers/globals.cjs";

// Mirrors installReplyOnboarding in browser-extension/terminal/reply-onboarding.ts.
type OnboardingRequest = (message: object) => Promise<object>;
interface OnboardingOptions {
  beforeComplete?: () => Promise<void>;
}
interface OnboardingUi {
  ready: Promise<unknown>;
  dispose(): void;
}
type InstallReplyOnboarding = (root: object, request: OnboardingRequest, initialProvider?: string, options?: OnboardingOptions) => unknown;
function isOnboardingModule(value: unknown): value is { installReplyOnboarding: InstallReplyOnboarding } {
  return isRecord(value) && typeof value.installReplyOnboarding === "function";
}
function isOnboardingUi(value: unknown): value is OnboardingUi {
  return isRecord(value) && value.ready instanceof Promise && typeof value.dispose === "function";
}
function load(): { installReplyOnboarding(root: object, request: OnboardingRequest, initialProvider?: string, options?: OnboardingOptions): OnboardingUi } {
  const file = path.resolve(__dirname, "../../browser-extension/terminal/reply-onboarding.ts");
  const loaded = loadTranspiled(file, { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 });
  if (!isOnboardingModule(loaded)) throw new TypeError("reply-onboarding.ts must export installReplyOnboarding");
  return {
    installReplyOnboarding(...args) {
      const ui = loaded.installReplyOnboarding(...args);
      if (!isOnboardingUi(ui)) throw new TypeError("installReplyOnboarding returned an unexpected shape");
      return ui;
    },
  };
}
// Requests reach the test only as plain objects; the fields read here are checked, preferences pass through.
const OnboardingMessage = z.object({ type: z.string().optional(), provider: z.string().optional(), preferences: z.unknown().optional() });
type OnboardingMessage = z.infer<typeof OnboardingMessage>;

async function page(t: TestContext, finish: "abort" | "close") {
  const { Window } = await import("happy-dom");
  const w = new Window();
  const restore = replaceGlobal("document", w.document);
  t.after(() => {
    restore();
    if (finish === "abort") w.happyDOM.abort();
    else w.happyDOM.close();
  });
  const root = w.document.createElement("section");
  return { w, root, ...controls(w, root) };
}
function controls(w: HappyWindow, root: ReturnType<HappyWindow["document"]["createElement"]>) {
  const find = (selector: string) => {
    const element = root.querySelector(selector);
    if (!element) throw new assert.AssertionError({ message: `missing ${selector}` });
    return element;
  };
  const typed = <T,>(selector: string, type: abstract new (...args: never[]) => T): T => {
    const element = find(selector);
    if (!(element instanceof type)) throw new assert.AssertionError({ message: `${selector} has an unexpected element type` });
    return element;
  };
  return {
    select: (selector: string) => typed(selector, w.HTMLSelectElement),
    input: (selector: string) => typed(selector, w.HTMLInputElement),
    textarea: (selector: string) => typed(selector, w.HTMLTextAreaElement),
    element: (selector: string) => typed(selector, w.HTMLElement),
  };
}
const tick = () => new Promise(setImmediate);

test("onboarding saves only chosen site, custom roles render as text, defaults remain usable", async (t) => {
  const { w, root, select, input, textarea, element } = await page(t, "abort");
  w.document.body.append(root);
  const writes: OnboardingMessage[] = [];
  const api = async (raw: object) => {
    const m = OnboardingMessage.parse(raw);
    if (m.type === "onboarding:save") writes.push(m);
    return { provider: m.provider, preferences: m.preferences || defaultPreferences() };
  };
  const ui = load().installReplyOnboarding(root, api);
  await ui.ready;
  assert.match(root.textContent, /0\/2/);
  assert.equal(select("[name=llm]").value, "claude");
  assert.equal(root.querySelectorAll("input[data-role]:checked").length, 3);
  assert.deepEqual([...root.querySelectorAll("[name=site] option")].map(option => option.textContent), ["Slack", "Chatwork", "Gmail", "X", "Teams"]);
  select("[name=site]").value = "chatwork";
  select("[name=site]").dispatchEvent(new w.Event("change"));
  await tick();
  element("[data-complete=llm]").click();
  await tick();
  assert.equal(writes[0]?.provider, "chatwork");
  assert.equal(Preferences.parse(writes[0]?.preferences).completed.llm, true);
  input("[name=role-title]").value = "<img src=x>";
  textarea("[name=role-description]").value = "根拠を丁寧に伝える。";
  element("[data-add-role]").click();
  assert.match(root.textContent, /<img src=x>/);
  assert.equal(root.querySelectorAll("img").length, 0);
  element("[data-complete=roles]").click();
  await tick();
  assert.equal(Preferences.parse(writes.at(-1)?.preferences).roles.at(-1)?.title, "<img src=x>");
  ui.dispose();
});
test("late earlier-site response cannot overwrite newly selected site", async (t) => {
  const { w, root, select } = await page(t, "abort");
  let resolve: (value: object) => void = () => {};
  const first = new Promise<object>((r) => (resolve = r));
  const ui = load().installReplyOnboarding(root, (raw) =>
    OnboardingMessage.parse(raw).provider === "slack" ? first : Promise.resolve({ provider: "chatwork", preferences: { ...defaultPreferences(), llm: "codex" } }),
  );
  select("[name=site]").value = "chatwork";
  select("[name=site]").dispatchEvent(new w.Event("change"));
  await tick();
  resolve({ provider: "slack", preferences: defaultPreferences() });
  await ui.ready;
  assert.equal(select("[name=llm]").value, "codex");
  ui.dispose();
});

test("deleting the custom role being edited resets editor so the next role can be added", async (t) => {
  const { root, input, textarea, element } = await page(t, "abort");
  const prefs = defaultPreferences();
  prefs.roles.push({ id: "custom_a", title: "元のロール", description: "元の説明", selected: true, custom: true });
  const writes: unknown[] = [],
    ui = load().installReplyOnboarding(root, async (raw) => {
      const m = OnboardingMessage.parse(raw);
      if (m.preferences) writes.push(m.preferences);
      return { provider: m.provider, preferences: m.preferences || prefs };
    });
  await ui.ready;
  const custom = element(".setup-role:last-child");
  custom.querySelectorAll("button")[0].click();
  custom.querySelectorAll("button")[1].click();
  input("[name=role-title]").value = "新しいロール";
  textarea("[name=role-description]").value = "新しい説明";
  element("[data-add-role]").click();
  element("[data-complete=roles]").click();
  await tick();
  const saved = Preferences.parse(writes[0]);
  assert.equal(saved.roles.filter((r) => r.custom).length, 1);
  assert.equal(saved.roles.find((r) => r.custom)?.title, "新しいロール");
  ui.dispose();
});
test("LLM prerequisite failure keeps completion unsaved and preserves user choices for retry", async (t) => {
  const { w, root, select, element } = await page(t, "close");
  const prefs = defaultPreferences();
  let writes = 0,
    allow = false;
  const ui = load().installReplyOnboarding(
    root,
    async (raw) => {
      const m = OnboardingMessage.parse(raw);
      if (m.type === "onboarding:save") writes++;
      return { provider: m.provider, preferences: m.preferences || prefs };
    },
    "slack",
    {
      beforeComplete: async () => {
        if (!allow) throw Error("Claude Codeにログインしてください。");
      },
    },
  );
  await ui.ready;
  select("[name=llm]").value = "codex";
  select("[name=llm]").dispatchEvent(new w.Event("change"));
  element("[data-complete=llm]").click();
  await tick();
  assert.equal(writes, 0);
  assert.match(root.textContent, /ログイン/);
  assert.equal(select("[name=llm]").value, "codex");
  assert.equal(element("[data-progress]").textContent, "0/2");
  allow = true;
  element("[data-complete=llm]").click();
  await tick();
  assert.equal(writes, 1);
  assert.equal(element("[data-progress]").textContent, "1/2");
  ui.dispose();
});

test("reply settings show the retry instructions, not the EXTENSION_NOT_ALLOWED code", async (t) => {
  const { root, element } = await page(t, "close");
  const ui = load().installReplyOnboarding(root, async () => ({ error: "EXTENSION_NOT_ALLOWED" }), "slack");
  await ui.ready;
  await tick();
  const text = element("[data-status]").textContent;
  assert.match(text, /10秒ほど待って/);
  assert.doesNotMatch(text, /EXTENSION_NOT_ALLOWED/);
});
