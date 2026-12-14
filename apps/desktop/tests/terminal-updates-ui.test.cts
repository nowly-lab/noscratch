import { test, type TestContext } from "node:test";
import * as assert from "node:assert/strict";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import ts from "typescript";
import * as React from "react";
import { createRequire } from "node:module";
import { createNativeUpdater, type UpdaterBackend, type UpdateStatus } from "../terminal/updater.cjs";
import { isRecord, loadTranspiled } from "./helpers/transpiled-module.cjs";
import { replaceGlobal } from "./helpers/globals.cjs";

const config = { version: 1, mode: "release", appVersion: "0.5.0", feedUrl: "https://example.com/releases/", storeUrl: null };
// The bridge subset NativeUpdates.tsx (LocalBridge in terminal/types.ts) uses.
interface UpdateBridge {
  updateStatus(): Promise<UpdateStatus>;
  updateAction(action: unknown): Promise<unknown>;
  onUpdateState(fn: (status: UpdateStatus) => void): () => void;
}
type NativeUpdatesComponent = (props: { bridge: UpdateBridge }) => React.ReactNode;
function isNativeUpdatesModule(value: unknown): value is { NativeUpdates: NativeUpdatesComponent } {
  return isRecord(value) && typeof value.NativeUpdates === "function";
}
function loadComponent(): NativeUpdatesComponent {
  const filename = path.resolve(__dirname, "../terminal/NativeUpdates.tsx");
  const component = loadTranspiled(filename, { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 });
  if (!isNativeUpdatesModule(component)) throw new TypeError("NativeUpdates.tsx must export NativeUpdates");
  return component.NativeUpdates;
}
// react-dom's Container type follows whichever DOM lib the program happens to include, which a
// happy-dom element never satisfies; the client entry is loaded and checked for the members used.
interface ReactRoot {
  render(node: React.ReactNode): void;
  unmount(): void;
}
function isReactDomClient(value: unknown): value is { createRoot: (container: object) => unknown } {
  return isRecord(value) && typeof value.createRoot === "function";
}
function isReactRoot(value: unknown): value is ReactRoot {
  return isRecord(value) && typeof value.render === "function" && typeof value.unmount === "function";
}
const reactDomClient: unknown = createRequire(__filename)("react-dom/client");
function createRoot(container: object): ReactRoot {
  if (!isReactDomClient(reactDomClient)) throw new TypeError("react-dom/client must export createRoot");
  const root = reactDomClient.createRoot(container);
  if (!isReactRoot(root)) throw new TypeError("react-dom/client createRoot returned an unexpected root");
  return root;
}
class FakeUpdater extends EventEmitter implements UpdaterBackend {
  autoDownload = false;
  autoInstallOnAppQuit = false;
  allowDowngrade = false;
  allowPrerelease = false;
  readonly hooks: { check(): void; download(): void; install(): void };
  constructor(hooks: { check(): void; download(): void; install(): void }) {
    super();
    this.hooks = hooks;
  }
  async checkForUpdates(): Promise<void> {
    this.hooks.check();
    this.emit("update-not-available");
  }
  async downloadUpdate(): Promise<void> {
    this.hooks.download();
  }
  quitAndInstall(): void {
    this.hooks.install();
  }
}
interface FixtureOptions {
  unavailableCode?: string;
  prepare?: () => Promise<{ status: string }>;
  errorReportingConfigured?: boolean;
}
async function fixture(t: TestContext, options: FixtureOptions = {}) {
  const { Window } = await import("happy-dom"),
    w = new Window({ url: "http://localhost/" });
  const restores = [
    replaceGlobal("window", w),
    replaceGlobal("document", w.document),
    replaceGlobal("navigator", w.navigator),
    replaceGlobal("HTMLElement", w.HTMLElement),
    replaceGlobal("IS_REACT_ACT_ENVIRONMENT", true),
  ];
  const { act } = React;
  let listener: ((status: UpdateStatus) => void) | null = null,
    checks = 0,
    downloads = 0,
    installs = 0;
  const updater = new FakeUpdater({
    check: () => checks++,
    download: () => downloads++,
    install: () => installs++,
  });
  const control = createNativeUpdater({
      config,
      updater: options.unavailableCode ? undefined : updater,
      unavailableCode: options.unavailableCode,
      prepare: options.prepare || (async () => ({ status: "ready" })),
      publish: (s) => listener?.(s),
    }),
    bridge: UpdateBridge = {
      updateStatus: async () => ({ ...control.status(), errorReportingConfigured: options.errorReportingConfigured }),
      updateAction: (a) => control.action(a),
      onUpdateState: (fn) => {
        listener = fn;
        return () => (listener = null);
      },
    };
  const element = w.document.createElement("div");
  w.document.body.append(element);
  const root = createRoot(element),
    Component = loadComponent();
  t.after(async () => {
    await act(async () => root.unmount());
    await w.happyDOM.close();
    for (const restore of restores) restore();
  });
  await act(async () => root.render(React.createElement(Component, { bridge })));
  const button = (text: string) => [...element.querySelectorAll("button")].find((x) => x.textContent === text);
  return {
    act,
    element,
    updater,
    control,
    get counts() {
      return { checks, downloads, installs };
    },
    button,
    press(text: string) {
      const found = button(text);
      if (!found) throw new TypeError(`missing button ${text}`);
      found.click();
    },
  };
}
test("actual native update UI retries installation after admission error without re-downloading", async (t) => {
  let unsupported = true;
  const f = await fixture(t, {
    prepare: async () => {
      if (unsupported) throw Object.assign(Error("old runtime"), { code: "UNSUPPORTED" });
      return { status: "ready" };
    },
  });
  await f.act(async () => {
    f.updater.emit("update-available", { version: "0.6.0" });
    f.updater.emit("update-downloaded", { version: "0.6.0" });
  });
  await f.act(async () => f.press("更新して再起動"));
  assert.match(f.element.textContent, /安全に自動更新できません/);
  const retry = f.button("更新の適用を再試行");
  assert.ok(retry, "downloaded update must expose actual install retry after admission failure");
  assert.equal(f.button("ダウンロード"), undefined);
  unsupported = false;
  await f.act(async () => retry.click());
  assert.equal(f.counts.installs, 1);
  assert.equal(f.counts.downloads, 0);
});
test("actual native update UI never claims latest before its first feed check", async (t) => {
  const f = await fixture(t);
  assert.equal(f.counts.checks, 0);
  assert.doesNotMatch(f.element.textContent, /最新のバージョンです/);
  assert.match(f.element.textContent, /更新はまだ確認していません/);
  await f.act(async () => f.press("更新を確認"));
  assert.equal(f.counts.checks, 1);
  assert.match(f.element.textContent, /最新のバージョンです/);
});

test("actual update UI explains moving release into Applications instead of calling it development", async (t) => {
  const f = await fixture(t, { unavailableCode: "MOVE_TO_APPLICATIONS" });
  assert.match(f.element.textContent, /アプリケーション.*移動/);
  assert.doesNotMatch(f.element.textContent, /ローカル開発版/);
  assert.equal(f.button("更新を確認"), undefined);
  assert.equal(f.counts.checks, 0);
});

test("actual update UI names PostHog as the error reporter and its configuration state", async (t) => {
  const configured = await fixture(t, { errorReportingConfigured: true });
  assert.match(configured.element.textContent, /エラー収集：PostHog設定済み/);
  assert.doesNotMatch(configured.element.textContent, /Sentry/);
});
test("actual update UI shows PostHog unconfigured when no project token is packaged", async (t) => {
  const unconfigured = await fixture(t, { errorReportingConfigured: false });
  assert.match(unconfigured.element.textContent, /エラー収集：PostHog未設定/);
  assert.doesNotMatch(unconfigured.element.textContent, /Sentry/);
});
