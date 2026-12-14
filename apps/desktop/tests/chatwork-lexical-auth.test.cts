import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import * as vm from "node:vm";
import { createRequire } from "node:module";
import type { BuildOptions } from "esbuild";
import { z } from "zod";
import { isRecord } from "./helpers/transpiled-module.cjs";

// The providers package owns the esbuild used to ship adapters; it is resolved from there and shape-checked.
// Only the member called is claimed; its result is validated with BuildResult before use.
interface Esbuild {
  buildSync(options: BuildOptions): unknown;
}
function isEsbuild(value: unknown): value is Esbuild {
  return isRecord(value) && typeof value.buildSync === "function";
}
const BuildResult = z.object({ outputFiles: z.array(z.object({ text: z.string() })) });
const esbuild: unknown = createRequire(path.resolve(__dirname, "../../../packages/slack-terminal-providers/package.json"))("esbuild");
if (!isEsbuild(esbuild)) throw new TypeError("esbuild did not export buildSync");
const output = BuildResult.parse(esbuild.buildSync({ entryPoints: [path.resolve(__dirname, "../../../packages/slack-terminal-providers/src/chatwork.ts")], bundle: true, platform: "browser", format: "iife", globalName: "ChatworkFixture", minify: true, write: false })).outputFiles[0];
assert.ok(output);
const bundle = output.text;

// The bundled adapter runs inside the VM page; its global is untyped data checked here.
interface ChatworkFixture {
  chatworkProbe(input: { conversationId: string; threadId: string; messageId: string }): Promise<unknown>;
  chatworkRead(input: { target: z.infer<typeof Target>; limit: number }): Promise<unknown>;
}
function isChatworkFixture(value: unknown): value is ChatworkFixture {
  return isRecord(value) && typeof value.chatworkProbe === "function" && typeof value.chatworkRead === "function";
}
const Target = z.looseObject({ accountId: z.string() });
const ReadResult = z.object({ messages: z.array(z.object({ ts: z.string() })) });

test("shipped Chatwork adapter reads top-level lexical credentials without exporting them on window", async () => {
  const row = { getAttribute: (name: string) => (name === "data-mid" ? "555" : "12345"), querySelector: () => ({}) };
  let request: { url: string | URL; options: unknown } | undefined;
  const sandbox: Record<string, unknown> = {
    URL,
    URLSearchParams,
    AbortSignal,
    location: new URL("https://www.chatwork.com/#!rid12345"),
    document: { querySelectorAll: () => [row] },
    fetch: async (url: string | URL, options: unknown) => {
      request = { url, options };
      return { ok: true, json: async () => ({ status: { success: true }, result: { chat_list: [{ id: "555", aid: "42", msg: "fixture" }] } }) };
    },
  };
  const page = vm.createContext(sandbox);
  vm.runInContext("let MYID='42';let ACCESS_TOKEN='fixture-only';const CLIENT_VER='20261027';" + bundle, page);
  assert.equal(Object.hasOwn(page, "MYID"), false);
  assert.equal(Object.hasOwn(page, "ACCESS_TOKEN"), false);
  const fixture = sandbox.ChatworkFixture;
  if (!isChatworkFixture(fixture)) throw new TypeError("ChatworkFixture global missing");
  const target = Target.parse(await fixture.chatworkProbe({ conversationId: "12345", threadId: "555", messageId: "555" }));
  assert.equal(target.accountId, "42");
  const result = ReadResult.parse(await fixture.chatworkRead({ target, limit: 100 }));
  assert.equal(result.messages[0]?.ts, "555");
  assert.ok(request);
  assert.equal(new URL(request.url).searchParams.get("_v"), "20261027");
  assert.equal(new URL(request.url).searchParams.get("_t"), "fixture-only");
  assert.doesNotMatch(JSON.stringify(target), /fixture-only|ACCESS_TOKEN/);
  vm.runInContext("MYID='43'", page);
  await assert.rejects(fixture.chatworkRead({ target, limit: 100 }), /TARGET_MISMATCH/);
});
