import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import ts from "typescript";
import { isRecord, loadTranspiled } from "./helpers/transpiled-module.cjs";

type ReplyProvider = "slack" | "chatwork" | "gmail" | "x";
type Tab = { url?: string };
type ActiveInfo = { tabId: number; windowId: number };
type ChangeInfo = { url?: string };
interface TestEvent<A extends unknown[]> {
  addListener(listener: (...args: A) => void): void;
  removeListener(listener: (...args: A) => void): void;
  fire(...args: A): void;
  readonly size: number;
}
// The subset of chrome.tabs that watchActiveReplyProvider reads.
interface TabsFake {
  query(queryInfo: object): Promise<Tab[]>;
  onActivated: TestEvent<[ActiveInfo]>;
  onUpdated: TestEvent<[number, ChangeInfo]>;
}
interface ActiveReplyProviderModule {
  watchActiveReplyProvider(changed: (provider: ReplyProvider) => void, tabs: TabsFake): { dispose(): void };
}
// The loaded module is claimed only as far as checked; the returned handle is checked separately.
interface LoadedModule {
  watchActiveReplyProvider(changed: (provider: ReplyProvider) => void, tabs: TabsFake): unknown;
}
function isActiveReplyProviderModule(value: unknown): value is LoadedModule {
  return isRecord(value) && typeof value.watchActiveReplyProvider === "function";
}
function isDisposable(value: unknown): value is { dispose(): void } {
  return isRecord(value) && typeof value.dispose === "function";
}

function load(): ActiveReplyProviderModule {
  const file = path.resolve(__dirname, "../../browser-extension/terminal/active-reply-provider.ts");
  const exports = loadTranspiled(file, { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 });
  if (!isActiveReplyProviderModule(exports)) throw new TypeError("active-reply-provider exports changed");
  return {
    watchActiveReplyProvider(changed, tabs) {
      const handle = exports.watchActiveReplyProvider(changed, tabs);
      if (!isDisposable(handle)) throw new TypeError("watchActiveReplyProvider returned an unexpected handle");
      return handle;
    },
  };
}
function event<A extends unknown[]>(): TestEvent<A> {
  const listeners = new Set<(...args: A) => void>();
  return {
    addListener: f => listeners.add(f),
    removeListener: f => listeners.delete(f),
    fire: (...args) => {
      for (const f of listeners) f(...args);
    },
    get size() {
      return listeners.size;
    },
  };
}
test("open side panel follows active site and navigation, then releases listeners", async () => {
  let url = "https://app.slack.com/client/T123456/C123456";
  const values: ReplyProvider[] = [], tabs: TabsFake = { query: async () => [{ url }], onActivated: event(), onUpdated: event() };
  const ui = load().watchActiveReplyProvider(p => values.push(p), tabs);
  await new Promise(setImmediate);
  url = "https://www.chatwork.com/#!rid222222";
  tabs.onActivated.fire({ tabId: 2, windowId: 1 });
  await new Promise(setImmediate);
  url = "https://mail.google.com/mail/u/0/#inbox";
  tabs.onUpdated.fire(2, { url });
  await new Promise(setImmediate);
  url = "https://x.com/home";
  tabs.onUpdated.fire(2, { url });
  await new Promise(setImmediate);
  assert.deepEqual(values, ["slack", "chatwork", "gmail", "x"]);
  url = "https://mail.google.com/mail/u/0/#inbox";
  tabs.onUpdated.fire(2, { url });
  await new Promise(setImmediate);
  tabs.onUpdated.fire(2, { url });
  await new Promise(setImmediate);
  assert.equal(values.length, 5);
  ui.dispose();
  assert.equal(tabs.onActivated.size, 0);
  assert.equal(tabs.onUpdated.size, 0);
});
test("late previous-tab query cannot replace a newer site and disposal ignores pending reads", async () => {
  const pending: ((tabs: Tab[]) => void)[] = [], values: ReplyProvider[] = [];
  const tabs: TabsFake = { query: () => new Promise<Tab[]>(r => pending.push(r)), onActivated: event(), onUpdated: event() };
  const settle = (index: number, result: Tab[]): void => {
    const resolve = pending[index];
    assert.ok(resolve);
    resolve(result);
  };
  const ui = load().watchActiveReplyProvider(p => values.push(p), tabs);
  tabs.onActivated.fire({ tabId: 2, windowId: 1 });
  settle(1, [{ url: "https://mail.google.com/mail/u/0/" }]);
  await new Promise(setImmediate);
  settle(0, [{ url: "https://app.slack.com/client/T123456/C123456" }]);
  await new Promise(setImmediate);
  assert.deepEqual(values, ["gmail"]);
  tabs.onActivated.fire({ tabId: 3, windowId: 1 });
  ui.dispose();
  settle(2, [{ url: "https://chatwork.com/" }]);
  await new Promise(setImmediate);
  assert.deepEqual(values, ["gmail"]);
});
