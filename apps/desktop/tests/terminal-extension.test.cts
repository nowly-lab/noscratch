import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID, webcrypto } from "node:crypto";
import { createRequire } from "node:module";
import { z } from "zod";
import { validateEndpoint } from "@slack-terminal/runtime/extension-identity";
const EXTENSION_ORIGIN = "chrome-extension://" + "b".repeat(32);
import { isRecord } from "./helpers/transpiled-module.cjs";

type ContentScriptSource = (file: string) => unknown;
function isContentScripts(value: unknown): value is { contentScriptSource: ContentScriptSource } {
  return isRecord(value) && typeof value.contentScriptSource === "function";
}
// Emitted from apps/browser-extension/terminal/content-scripts.cts by its own tsconfig.
const contentScripts: unknown = createRequire(__filename)("../../browser-extension/terminal/content-scripts.cjs");
function contentScriptSource(file: string): string {
  if (!isContentScripts(contentScripts)) throw new TypeError("content-scripts.cjs must export contentScriptSource");
  const source = contentScripts.contentScriptSource(file);
  if (typeof source !== "string") throw new TypeError("contentScriptSource must return a string");
  return source;
}

const CaptureState = z.object({
  status: z.string(),
  id: z.string().optional(),
  captureId: z.string().optional(),
  issuedAt: z.number().optional(),
});
interface InlineController {
  dispose(): void;
  captureState(): unknown;
  handleMessage(message: object): void;
}
function isInlineController(value: unknown): value is InlineController {
  return (
    isRecord(value) &&
    typeof value.dispose === "function" &&
    typeof value.captureState === "function" &&
    typeof value.handleMessage === "function"
  );
}
function isInlinePanels(value: unknown): value is { create: (deps: unknown) => unknown } {
  return isRecord(value) && typeof value.create === "function";
}
interface RuntimeMessage {
  type: string;
  panelId?: string;
}

test("extension pages (any keyless unpacked ID) admit only loopback terminal endpoints", () => {
  assert.equal(validateEndpoint("ws://127.0.0.1:4444/terminal", EXTENSION_ORIGIN), true);
  for (const endpoint of [
    "ws://evil.test:4444/terminal",
    "ws://127.0.0.1:4444/other",
    "ws://u:p@127.0.0.1:4444/terminal",
    "ws://127.0.0.1:4444/terminal?x=1",
  ])
    assert.equal(validateEndpoint(endpoint, EXTENSION_ORIGIN), false);
  // Without manifest.key the unpacked ID is path-derived; the page running this code is the extension itself.
  assert.equal(
    validateEndpoint("ws://127.0.0.1:4444/terminal", "chrome-extension://" + "a".repeat(32)),
    true,
  );
  assert.equal(validateEndpoint("ws://127.0.0.1:4444/terminal", "chrome-extension:"), false);
  assert.equal(validateEndpoint("ws://127.0.0.1:4444/terminal", "https://app.slack.com"), false);
  assert.equal(
    validateEndpoint("ws://192.168.0.12:4444/terminal", "http://192.168.0.12:4444"),
    true,
  );
});
test("new launches get fresh capture/request IDs; existing message reopen never launches again", async (t) => {
  const { Window } = await import("happy-dom");
  const w = new Window({ url: "https://app.slack.com/client/T000001/C000001", settings: { disableIframePageLoading: true } });
  t.after(() => w.happyDOM.close());
  Object.defineProperty(w, "crypto", { value: webcrypto });
  let click: Function | undefined;
  let controller: InlineController | undefined;
  let issued = 0;
  const elementPrototype = w.Element.prototype;
  const add = elementPrototype.addEventListener;
  elementPrototype.addEventListener = function (type, fn, ...rest) {
    if (type === "click" && this.hasAttribute("data-slack-codex-reply") && typeof fn === "function") click = fn;
    return add.call(this, type, fn, ...rest);
  };
  const target = { provider: "slack", workspaceId: "T000001", channelId: "C000001", threadTs: "1720000000.000001", messageTs: "1720000000.000001" };
  const context = {
    workspaceId: target.workspaceId,
    workspaceName: "Fixture",
    channelId: target.channelId,
    threadTs: target.threadTs,
    messageTs: target.messageTs,
    messages: [{ ts: target.messageTs, author: "a", text: "Message" }],
    completeness: "partial",
    note: "",
  };
  Object.assign(w, {
    slackReplyCapture: { rows: ".message", read: () => ({ text: "Message" }), capture: async () => context, identity: () => target, anchor: (r: unknown) => r },
  });
  w.document.body.innerHTML = '<div class="message">Message</div>';
  Object.assign(w, {
    chrome: {
      runtime: {
        id: "owned",
        getURL: (p: string) => "chrome-extension://owned/" + p,
        onMessage: { addListener() {} },
        async sendMessage(m: RuntimeMessage) {
          if (m.type === "setup:reply") return { status: "ready" };
          if (m.type === "inline:list") return [];
          if (m.type === "reply:capture") return { captureId: "server-capture-" + ++issued };
          if (m.type === "inline:open" || m.type === "inline:restore") return { status: "ready", panelId: m.panelId, key: "target", token: randomUUID() };
          return { status: "closed" };
        },
      },
    },
  });
  for (const name of ["reply-preparation.js", "inline-panels.js"]) w.eval(contentScriptSource(name));
  const panels: unknown = Reflect.get(w, "noscratchInlinePanels");
  if (!isInlinePanels(panels)) throw new TypeError("inline-panels.js must install noscratchInlinePanels.create");
  const factory = panels.create;
  panels.create = (deps: unknown) => {
    const created = factory(deps);
    if (!isInlineController(created)) throw new TypeError("inline panel controller shape changed");
    return (controller = created);
  };
  w.eval(contentScriptSource("content.js"));
  t.after(() => requireController().dispose());
  const clickReply = async (): Promise<void> => {
    if (!click) throw new TypeError("content.js registered no reply click listener");
    const result: unknown = Reflect.apply(click, undefined, [{ isTrusted: true, stopPropagation() {} }]);
    await result;
  };
  const requireController = (): InlineController => {
    if (!controller) throw new TypeError("inline panel controller was not created");
    return controller;
  };
  const captureState = () => CaptureState.parse(requireController().captureState());
  const before = Date.now();
  await clickReply();
  const first = captureState();
  await clickReply();
  assert.equal(issued, 1);
  assert.equal(captureState().id, first.id);
  requireController().handleMessage({ type: "inline:session-status", key: "target", state: "stopped" });
  await clickReply();
  const second = captureState();
  assert.equal(first.status, "ready");
  assert.equal(second.status, "ready");
  assert.notEqual(first.id, second.id);
  assert.equal(first.captureId, "server-capture-1");
  assert.equal(second.captureId, "server-capture-2");
  assert.ok((first.issuedAt ?? Number.NaN) >= before && (first.issuedAt ?? Number.NaN) <= Date.now());
});
test("legacy terminal background registers no duplicate listener", () => {
  // The only worker is bundled from worker.ts; no tracked legacy background script remains to be loaded beside it.
  assert.equal(fs.existsSync(path.join(__dirname, "../../browser-extension/terminal/background.js")), false);
});
