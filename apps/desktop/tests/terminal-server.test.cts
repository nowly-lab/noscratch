import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import { mkdtempSync, rmSync, realpathSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter, once } from "node:events";
import { createRequire } from "node:module";
import { z } from "zod";
import { createTerminalServer, type ServerManager, type TerminalServer } from "@slack-terminal/runtime/server";
import { nacl, b64, bytes, seal, open } from "@slack-terminal/runtime/crypto";
import { LEGACY_EXTENSION_ID, extensionIdForPath, unpackedExtensionPath } from "@slack-terminal/runtime/extension-origins";
const EXTENSION_ORIGIN = "chrome-extension://" + LEGACY_EXTENSION_ID;
import { createSessionManager } from "@slack-terminal/runtime/sessions";
import { createReplyManager } from "@slack-terminal/runtime/replies";
import { createReplyDirectory } from "@slack-terminal/runtime/reply-directory";
import { createReplyControl } from "@slack-terminal/runtime/reply-control";
import { Session as SessionSchema } from "@slack-terminal/runtime/contracts";
import { createExtensionBridge } from "@slack-terminal/runtime/extension-bridge";
import type { PtyExit, Response } from "@slack-terminal/runtime/types";

// `ws` ships no type declarations in this workspace; the client constructor is loaded and every
// constructed socket is shape-checked by `checkedSocket` before use.
interface ClientSocket extends EventEmitter {
  send(data: string): void;
  close(): void;
}
type ClientSocketConstructor = new (url: string, options: { origin: string }) => unknown;
function isClientSocketConstructor(value: unknown): value is ClientSocketConstructor {
  return typeof value === "function";
}
function isClientSocket(value: unknown): value is ClientSocket {
  return value instanceof EventEmitter && "send" in value && typeof value.send === "function" && "close" in value && typeof value.close === "function";
}
function checkedSocket(value: unknown): ClientSocket {
  if (!isClientSocket(value)) throw new TypeError("ws constructed an unexpected WebSocket");
  return value;
}
const wsModule: unknown = createRequire(__filename)("ws");
if (!isClientSocketConstructor(wsModule)) throw new TypeError("ws did not export a WebSocket constructor");
const WebSocket: ClientSocketConstructor = wsModule;

const OfferPayload = z.object({ offer: z.string(), publicKey: z.string() });
const ServerMessage = z.looseObject({
  type: z.string(),
  id: z.string().optional(),
  appId: z.string().optional(),
  cwd: z.string().optional(),
  challenge: z.string().optional(),
  deviceId: z.string().optional(),
  deviceToken: z.string().optional(),
  response: z.looseObject({ ok: z.boolean(), value: z.unknown().optional() }).optional(),
});
type ServerMessage = z.infer<typeof ServerMessage>;
const CwdValue = z.looseObject({ cwd: z.string().nullable() });

const offerPayload = (url: string) => OfferPayload.parse(JSON.parse(Buffer.from(new URL(url).hash.slice(1), "base64url").toString()));
const decrypt = (raw: unknown, key: Uint8Array): ServerMessage => ServerMessage.parse(open(String(raw), key));
function endpointOf(server: TerminalServer): string {
  const endpoint = server.status().endpoint;
  if (endpoint === null) throw new Error("server has no endpoint");
  return endpoint;
}
function portOf(server: http.Server): number {
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("server is not listening on a port");
  return address.port;
}
// Fakes implement the full ServerManager; members a test never reaches fail loudly.
const unused = (name: string) => () => { throw new Error(`unexpected ${name}`); };
function fakeManager(request: () => Promise<Response>): ServerManager {
  return {
    appId: "app",
    subscribe() {
      return () => {};
    },
    disconnect() {},
    request,
    beginUpdateWork: unused("beginUpdateWork"),
    prepareUpdate: unused("prepareUpdate"),
  };
}

test("real WS pairing is one-use, encrypted, revocable and rejects foreign origins", async () => {
  const dir = mkdtempSync(join(tmpdir(), "se-ws-"));
  let calls = 0;
  const manager = fakeManager(async () => {
    calls++;
    return { ok: true, value: { appId: "app", sessions: [] } };
  });
  const server = createTerminalServer({ manager, userData: dir, staticRoot: dir });
  await server.start();
  try {
    const offer = server.createOffer();
    const u = new URL(offer.url);
    const credential = offerPayload(offer.url);
    const ws = checkedSocket(new WebSocket(endpointOf(server), { origin: u.origin }));
    await once(ws, "open");
    const keys = nacl.box.keyPair(),
      key = nacl.box.before(bytes(credential.publicKey, 32), keys.secretKey);
    ws.send(JSON.stringify({ type: "hello", publicKey: b64(keys.publicKey) }));
    let [msg]: unknown[] = await once(ws, "message");
    const challenge = decrypt(msg, key);
    ws.send(
      seal(
        { type: "auth", challenge: challenge.challenge, offer: credential.offer, label: "Test" },
        key,
      ),
    );
    [msg] = await once(ws, "message");
    const auth = decrypt(msg, key);
    assert.equal(auth.type, "ready");
    assert.ok(auth.deviceToken);
    ws.send(seal({ type: "request", n: 1, id: "1", command: { op: "list", appId: "app" } }, key));
    [msg] = await once(ws, "message");
    assert.equal(decrypt(msg, key).response?.ok, true);
    assert.equal(calls, 1);
    const closed = once(ws, "close");
    server.revoke(String(auth.deviceId));
    await closed;
    const bad = checkedSocket(new WebSocket(endpointOf(server), { origin: "http://evil.invalid" }));
    bad.on("error", () => {});
    await new Promise((resolve) => bad.once("close", resolve));
    assert.equal(calls, 1);
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
async function connect(server: TerminalServer, offer: { url: string }, credential?: string, origin?: string, auth?: Record<string, string>) {
  const u = new URL(offer.url),
    payload = offerPayload(offer.url),
    ws = checkedSocket(new WebSocket(endpointOf(server), { origin: origin || u.origin }));
  await once(ws, "open");
  const keys = nacl.box.keyPair(),
    key = nacl.box.before(bytes(payload.publicKey, 32), keys.secretKey);
  const messages: ServerMessage[] = [],
    waiters: ((message: ServerMessage) => void)[] = [];
  ws.on("message", (raw: unknown) => {
    const message = decrypt(raw, key);
    const waiter = waiters.shift();
    if (waiter) waiter(message);
    else messages.push(message);
  });
  const next = (): Promise<ServerMessage> => {
    const queued = messages.shift();
    return queued ? Promise.resolve(queued) : new Promise((resolve) => waiters.push(resolve));
  };
  ws.send(JSON.stringify({ type: "hello", publicKey: b64(keys.publicKey) }));
  const challenge = await next();
  const closed = new Promise((resolve) => ws.once("close", resolve));
  ws.send(
    seal(
      {
        type: "auth",
        challenge: challenge.challenge,
        ...(auth ?? (credential ? { deviceToken: credential } : { offer: payload.offer })),
      },
      key,
    ),
  );
  return { ws, key, next, closed, payload };
}
test("expired/used offers and encrypted replay are rejected; device can resume", async () => {
  const dir = mkdtempSync(join(tmpdir(), "se-auth-"));
  let clock = 0,
    calls = 0;
  const manager = fakeManager(async () => {
    calls++;
    return { ok: true, value: null };
  });
  const server = createTerminalServer({
    manager,
    userData: dir,
    staticRoot: dir,
    now: () => clock,
  });
  await server.start();
  try {
    const old = server.createOffer();
    clock = 120001;
    const expired = await connect(server, old);
    await expired.closed;
    assert.equal(calls, 0);
    const offer = server.createOffer(),
      first = await connect(server, offer);
    const ready = await first.next();
    assert.equal(ready.type, "ready");
    const reused = await connect(server, offer);
    await reused.closed;
    first.ws.close();
    await first.closed;
    const resumed = await connect(server, offer, ready.deviceToken);
    assert.equal((await resumed.next()).deviceId, ready.deviceId);
    const req = { type: "request", n: 1, id: "x", command: { op: "list", appId: "app" } };
    resumed.ws.send(seal(req, resumed.key));
    assert.equal((await resumed.next()).type, "response");
    resumed.ws.send(seal(req, resumed.key));
    await resumed.closed;
    assert.equal(calls, 1);
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("occupied preferred port falls back; listener serves only its own host and known assets", async () => {
  const occupied = http.createServer();
  await new Promise<void>((resolve) => occupied.listen(0, "127.0.0.1", resolve));
  const dir = mkdtempSync(join(tmpdir(), "se-host-"));
  fs.writeFileSync(join(dir, "index.html"), "fixture");
  const manager = fakeManager(unused("request"));
  const server = createTerminalServer({
    manager,
    userData: dir,
    staticRoot: dir,
    preferredPort: portOf(occupied),
  });
  try {
    await server.start();
    assert.notEqual(server.status().port, portOf(occupied));
    assert.equal((await fetch(server.status().urls[0])).status, 200);
    assert.equal((await fetch(server.status().urls[0] + "/terminal-devices.json")).status, 404);
    const status = await new Promise((resolve) => {
      http.get(server.status().urls[0], { headers: { host: "evil.invalid" } }, (r) => {
        r.resume();
        resolve(r.statusCode);
      });
    });
    assert.equal(status, 403);
  } finally {
    await server.stop();
    await new Promise((resolve) => occupied.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("product extension pairs with auth; Slack and foreign extensions are rejected; port survives restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "se-extension-"));
  let calls = 0;
  const manager = fakeManager(async () => {
    calls++;
    return { ok: true, value: null };
  });
  let server = createTerminalServer({ manager, userData: dir, staticRoot: dir });
  try {
    await server.start();
    const port = server.status().port;
    for (const origin of ["https://app.slack.com", "chrome-extension://" + "a".repeat(32)]) {
      const ws = checkedSocket(new WebSocket(endpointOf(server), { origin }));
      ws.on("error", () => {});
      await new Promise((resolve) => ws.once("close", resolve));
    }
    assert.equal(calls, 0);
    const offer = server.createOffer();
    const c = await connect(server, offer, undefined, EXTENSION_ORIGIN);
    assert.equal((await c.next()).type, "ready");
    c.ws.send(
      seal({ type: "request", n: 1, id: "e", command: { op: "list", appId: "app" } }, c.key),
    );
    assert.equal((await c.next()).response?.ok, true);
    assert.equal(calls, 1);
    c.ws.close();
    await c.closed;
    const home = mkdtempSync(join(tmpdir(), "se-home-")), previousHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const unpacked = await connect(server, server.createOffer(), undefined, "chrome-extension://" + extensionIdForPath(unpackedExtensionPath(home)));
      assert.equal((await unpacked.next()).type, "ready");
      unpacked.ws.close();
      await unpacked.closed;
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
    }
    await server.stop();
    server = createTerminalServer({ manager, userData: dir, staticRoot: dir });
    await server.start();
    assert.equal(server.status().port, port);
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
test('paired extension receives default cwd, opens native picker and creates a Mac session',async()=>{
 const dir=realpathSync(mkdtempSync(join(tmpdir(),'se-extension-create-')));let picks=0,spawned=0;
 const base=createSessionManager({cwd:dir,shell:'/bin/zsh',spawn:()=>{spawned++;let exit:((event:PtyExit)=>void)|undefined;return {onData(){},onExit(fn){exit=fn;},write(){},resize(){},kill(){if(!exit)throw new Error('exit listener missing');exit({exitCode:0});}};}});
 const manager=createReplyManager({manager:base,userData:dir,defaultDirectory:dir,chooseDirectory:async()=>{picks++;return dir;}});
 const server=createTerminalServer({manager,userData:dir,staticRoot:dir});await server.start();let connection:Awaited<ReturnType<typeof connect>>|undefined;
 try{
  connection=await connect(server,server.createOffer(),undefined,EXTENSION_ORIGIN);
  const conn=connection;
  const ready=await conn.next();assert.equal(ready.cwd,dir);
  let n=0;
  const request=async(command:Record<string,unknown>)=>{const id=String(++n);conn.ws.send(seal({type:'request',n,id,command:{appId:ready.appId,...command}},conn.key));for(;;){const m=await conn.next();if(m.type==='response'&&m.id===id&&m.response)return m.response;}};
  assert.equal(CwdValue.parse((await request({op:'choose-directory',requestId:'picker'})).value).cwd,dir);
  await request({op:'choose-directory',requestId:'picker'});assert.equal(picks,1);
  const created=await request({op:'create',requestId:'create',cwd:ready.cwd,title:'Extension QA'});
  assert.equal(created.ok,true);assert.equal(CwdValue.parse(created.value).cwd,dir);assert.equal(spawned,1);
 }finally{connection?.ws.close();await server.stop();await manager.shutdown();rmSync(dir,{recursive:true,force:true});}
});
const MANAGEMENT_TOKEN = "m".repeat(64);
const EventFrame = z.looseObject({ type: z.literal("event"), event: z.looseObject({ type: z.string(), session: SessionSchema.optional() }) });
const ReplyListValue = z.strictObject({ replies: z.array(z.looseObject({ sessionId: z.string(), provider: z.string() })), pending: z.array(z.looseObject({ sendId: z.string() })) });
type Connected = Awaited<ReturnType<typeof connect>>;
// Sends one command and returns its response with every event that arrived before it.
function requester(conn: Connected, appId: string) {
  let n = 0;
  return async (command: Record<string, string | number | string[] | Record<string, string | null>>) => {
    const id = String(++n);
    conn.ws.send(seal({ type: "request", n, id, command: { appId, ...command } }, conn.key));
    const events: z.infer<typeof EventFrame>["event"][] = [];
    for (;;) {
      const message = await conn.next();
      if (message.type === "event") events.push(EventFrame.parse(message).event);
      else if (message.type === "response" && message.id === id && message.response) return { response: message.response, events };
    }
  };
}
async function replyStack(options: { focusTab?: (input: { tabId: number; connectionId: string }) => Promise<"ok" | "TAB_CLOSED"> } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "se-reply-stack-")));
  const base = createSessionManager({ cwd: dir, shell: "/bin/zsh", spawn: () => { let exit: ((event: PtyExit) => void) | undefined; return { onData() {}, onExit(fn) { exit = fn; }, write() {}, resize() {}, kill() { exit?.({ exitCode: 0 }); } }; } });
  const directory = createReplyDirectory();
  const manager = createReplyManager({ manager: base, userData: dir, defaultDirectory: dir, chooseDirectory: async () => dir, directory });
  const replyControl = createReplyControl({ manager, directory, ...(options.focusTab ? { focusTab: options.focusTab } : {}) });
  const server = createTerminalServer({ manager, userData: dir, staticRoot: dir, replyControl, management: { token: MANAGEMENT_TOKEN, status: () => ({}), stop: async () => {} } });
  await server.start();
  const extension = await connect(server, server.createOffer(), undefined, EXTENSION_ORIGIN);
  const extensionReady = await extension.next();
  const management = await connect(server, server.createOffer(), undefined, EXTENSION_ORIGIN, { managementToken: MANAGEMENT_TOKEN });
  const managementReady = await management.next();
  assert.equal(extensionReady.type, "ready");
  assert.equal(managementReady.type, "ready");
  return {
    dir, base, manager, directory, server,
    extension: requester(extension, manager.appId),
    management: requester(management, manager.appId),
    async close() { extension.ws.close(); management.ws.close(); await server.stop(); await manager.shutdown(); rmSync(dir, { recursive: true, force: true }); },
  };
}
const replyMeta = (sessionId: string, generation: string) => ({ sessionId, generation, provider: "slack" as const, workspaceName: "Fixture", conversationLabel: "#design", llm: "codex" as const, startedAt: 1 });
test("extension connections never receive management events", async () => {
  const stack = await replyStack();
  try {
    stack.manager.publish({ type: "reply-meta", meta: replyMeta("s1", "g1") });
    const created = await stack.management({ op: "create", requestId: "plain", cwd: stack.dir, title: "Plain" });
    assert.equal(created.response.ok, true);
    assert.ok(created.events.some(event => event.type === "reply-meta"));
    const listed = await stack.extension({ op: "list" });
    assert.equal(listed.response.ok, true);
    assert.equal(listed.events.some(event => event.type === "reply-meta"), false);
    const sessions = listed.events.flatMap(event => event.session ? [event.session] : []);
    assert.ok(sessions.length > 0);
    for (const session of sessions) assert.equal(Object.keys(session).length, 10);
  } finally { await stack.close(); }
});
test("reply-list requires management", async () => {
  const stack = await replyStack();
  try {
    stack.directory.record(replyMeta("s1", "g1"));
    const refused = await stack.extension({ op: "reply-list" });
    assert.equal(refused.response.ok, false);
    assert.equal((await stack.extension({ op: "list" })).response.ok, true);
    const listed = await stack.management({ op: "reply-list" });
    assert.equal(listed.response.ok, true);
    const value = ReplyListValue.parse(listed.response.value);
    assert.deepEqual(value.replies.map(reply => reply.sessionId), ["s1"]);
    assert.deepEqual(value.pending, []);
  } finally { await stack.close(); }
});
const Coded = z.looseObject({ code: z.string() });
test("pending-send commands require management", async () => {
  const stack = await replyStack();
  try {
    const confirm = { op: "pending-send-confirm", sessionId: "s1", sendId: "send-1", text: "本文" };
    assert.equal(Coded.parse((await stack.extension(confirm)).response).code, "UNAUTHORIZED");
    assert.equal(Coded.parse((await stack.extension({ op: "pending-send-cancel", sessionId: "s1", sendId: "send-1" })).response).code, "UNAUTHORIZED");
    assert.equal(Coded.parse((await stack.management(confirm)).response).code, "NOT_FOUND");
    assert.equal(Coded.parse((await stack.management({ op: "pending-send-cancel", sessionId: "s1", sendId: "send-1" })).response).code, "NOT_FOUND");
    // Only the Mac app adds or removes files, and only on a send waiting for it.
    const attach = { op: "pending-send-attach", sessionId: "s1", sendId: "send-1", paths: ["/tmp/a.txt"] };
    const detach = { op: "pending-send-detach", sessionId: "s1", sendId: "send-1", attachmentId: "file-1" };
    assert.equal(Coded.parse((await stack.extension(attach)).response).code, "UNAUTHORIZED");
    assert.equal(Coded.parse((await stack.extension(detach)).response).code, "UNAUTHORIZED");
    assert.equal(Coded.parse((await stack.management(attach)).response).code, "NOT_FOUND");
    assert.equal(Coded.parse((await stack.management(detach)).response).code, "NOT_FOUND");
    assert.equal(Coded.parse((await stack.management({ ...confirm, attachmentIds: ["file-1"] })).response).code, "NOT_FOUND");
    assert.equal(Coded.parse((await stack.management({ ...attach, paths: [] })).response).code, "INVALID_REQUEST");
  } finally { await stack.close(); }
});
const boundTarget = { provider: "slack" as const, connectionId: "profile-A", workspaceId: "T123456", accountId: "U123456", conversationId: "C123456", threadId: "1710000000.000001", messageId: "1710000000.000001" };
const Created = z.looseObject({ id: z.string(), generation: z.string() });
async function boundSession(stack: Awaited<ReturnType<typeof replyStack>>) {
  const created = await stack.base.createReplySession("client", { op: "create", appId: stack.manager.appId, requestId: "bound", cwd: stack.dir, title: "Reply", codexPrompt: "draft" }, { target: boundTarget, credentialRef: "credential", tabId: 7 }, "owner");
  if (!created.ok) throw Error("bound session failed");
  return Created.parse(created.value);
}
test("reply-reveal from the extension emits reveal to management only", async () => {
  const stack = await replyStack();
  try {
    const session = await boundSession(stack);
    const revealed = await stack.extension({ op: "reply-reveal", sessionId: session.id, generation: session.generation });
    assert.equal(revealed.response.ok, true);
    const extensionSeen = await stack.extension({ op: "list" });
    assert.equal([...revealed.events, ...extensionSeen.events].some(event => event.type === "reveal"), false);
    const managementSeen = await stack.management({ op: "list" });
    assert.deepEqual(managementSeen.events.filter(event => event.type === "reveal"), [{ type: "reveal", sessionId: session.id }]);
    assert.equal(Coded.parse((await stack.extension({ op: "reply-reveal", sessionId: "missing", generation: "g" })).response).code, "NOT_FOUND");
  } finally { await stack.close(); }
});
test("reply-focus-tab focuses the bound tab", async () => {
  const focused: { tabId: number; connectionId: string }[] = [];
  const stack = await replyStack({ focusTab: async input => { focused.push(input); return "ok"; } });
  try {
    const session = await boundSession(stack);
    assert.equal(Coded.parse((await stack.extension({ op: "reply-focus-tab", sessionId: session.id })).response).code, "UNAUTHORIZED");
    assert.equal((await stack.management({ op: "reply-focus-tab", sessionId: session.id })).response.ok, true);
    assert.ok(stack.base.rebindReplyTab({ sessionId: session.id, generation: session.generation, principal: "owner", connectionId: "profile-A", fromTabId: 7, toTabId: 9 }));
    assert.equal((await stack.management({ op: "reply-focus-tab", sessionId: session.id })).response.ok, true);
    assert.deepEqual(focused, [{ tabId: 7, connectionId: "profile-A" }, { tabId: 9, connectionId: "profile-A" }]);
  } finally { await stack.close(); }
});
test("reply-focus-tab reports TAB_CLOSED", async () => {
  const stack = await replyStack({ focusTab: async () => "TAB_CLOSED" });
  try {
    const session = await boundSession(stack);
    assert.equal(Coded.parse((await stack.management({ op: "reply-focus-tab", sessionId: session.id })).response).code, "TAB_CLOSED");
  } finally { await stack.close(); }
});
test("reply-focus-tab reports NOT_FOUND for a session without a binding", async () => {
  let calls = 0;
  const stack = await replyStack({ focusTab: async () => { calls++; return "ok"; } });
  try {
    const plain = await stack.management({ op: "create", requestId: "plain", cwd: stack.dir, title: "Plain" });
    const session = Created.parse(plain.response.value);
    assert.equal(Coded.parse((await stack.management({ op: "reply-focus-tab", sessionId: session.id })).response).code, "NOT_FOUND");
    assert.equal(Coded.parse((await stack.management({ op: "reply-focus-tab", sessionId: "missing" })).response).code, "NOT_FOUND");
    assert.equal(calls, 0);
  } finally { await stack.close(); }
});
// Security audit 2026-12-01: extension bootstrap devices are extension-scoped.
async function extensionDevice(stack: Awaited<ReturnType<typeof replyStack>>, principal = "owner") {
  const device = stack.server.issueExtensionDevice(principal);
  const conn = await connect(stack.server, stack.server.createOffer(), device.token, EXTENSION_ORIGIN);
  const ready = await conn.next();
  assert.equal(ready.type, "ready");
  return { conn, request: requester(conn, stack.manager.appId) };
}
const Listed = z.looseObject({ sessions: z.array(z.looseObject({ id: z.string() })) });
test("extension-scoped device cannot create, input or attach a session", async () => {
  const stack = await replyStack();
  try {
    const { conn, request } = await extensionDevice(stack);
    const plain = Created.parse((await stack.management({ op: "create", requestId: "plain", cwd: stack.dir, title: "Plain" })).response.value);
    assert.equal(Coded.parse((await request({ op: "create", requestId: "x", cwd: stack.dir, title: "X" })).response).code, "UNAUTHORIZED");
    assert.equal(Coded.parse((await request({ op: "input", sessionId: plain.id, generation: plain.generation, data: "id\r" })).response).code, "UNAUTHORIZED");
    assert.equal(Coded.parse((await request({ op: "attach", sessionId: plain.id, generation: plain.generation })).response).code, "UNAUTHORIZED");
    assert.equal(Coded.parse((await request({ op: "workspace-folder", requestId: "w", provider: "slack", workspaceId: "T123456", cwd: stack.dir })).response).code, "UNAUTHORIZED");
    const all = Listed.parse((await stack.management({ op: "list" })).response.value);
    assert.deepEqual(all.sessions.map(s => s.id), [plain.id]);
    conn.ws.close();
  } finally { await stack.close(); }
});
test("extension-scoped device lists and stops only its own replies and keeps reply settings", async () => {
  const stack = await replyStack();
  try {
    const own = await boundSession(stack);
    const plain = Created.parse((await stack.management({ op: "create", requestId: "plain", cwd: stack.dir, title: "Plain" })).response.value);
    const { conn, request } = await extensionDevice(stack, "owner");
    const listed = await request({ op: "list" });
    assert.deepEqual(Listed.parse(listed.response.value).sessions.map(s => s.id), [own.id]);
    assert.notEqual(Coded.safeParse((await request({ op: "reply-preferences", provider: "slack" })).response).data?.code, "UNAUTHORIZED");
    assert.notEqual(Coded.safeParse((await request({ op: "reply-readiness", provider: "slack" })).response).data?.code, "UNAUTHORIZED");
    assert.equal(Coded.parse((await request({ op: "stop", sessionId: plain.id, generation: plain.generation, requestId: "s1" })).response).code, "UNAUTHORIZED");
    assert.equal((await request({ op: "stop", sessionId: own.id, generation: own.generation, requestId: "s2" })).response.ok, true);
    conn.ws.close();
  } finally { await stack.close(); }
});
const SavedKnowledge = z.strictObject({ knowledge: z.looseObject({ id: z.string(), title: z.string(), workspaceId: z.string().nullable(), file: z.string() }), created: z.boolean() });
test("extension-scoped device saves selected text as knowledge, once per page and text, with sanitized failures", async () => {
  const stack = await replyStack();
  try {
    const { conn, request } = await extensionDevice(stack, "owner");
    const knowledge = { provider: "slack", workspaceId: "T123456", text: "手順\n1. 確認する", sourceUrl: "https://app.slack.com/client/T123456/C123", sourceTitle: "general - Slack" };
    const first = await request({ op: "knowledge-save", requestId: "k1", knowledge });
    assert.equal(first.response.ok, true, JSON.stringify(first.response));
    const saved = SavedKnowledge.parse(first.response.value);
    assert.equal(saved.created, true);
    assert.equal(saved.knowledge.title, "手順");
    assert.equal(saved.knowledge.workspaceId, "T123456");
    // Saved in the workspace's working folder (here the managed folder, <defaultDirectory>/slack/<workspace>, none being set), not the profile.
    const knowledgeDir = join(stack.dir, "slack", "T123456", "knowledge");
    assert.equal(existsSync(join(stack.dir, "knowledge")), false);
    const index = JSON.parse(readFileSync(join(knowledgeDir, "index.json"), "utf8"));
    assert.deepEqual(index.entries.map((e: { id: string }) => e.id), [saved.knowledge.id]);
    assert.match(readFileSync(join(knowledgeDir, saved.knowledge.file), "utf8"), /\n---\n\n手順\n1\. 確認する\n$/);
    const again = SavedKnowledge.parse((await request({ op: "knowledge-save", requestId: "k2", knowledge })).response.value);
    assert.deepEqual([again.created, again.knowledge.id], [false, saved.knowledge.id]);
    assert.equal(Coded.parse((await request({ op: "knowledge-save", requestId: "k3", knowledge: { ...knowledge, sourceUrl: "file:///etc/hosts" } })).response).code, "INVALID_REQUEST");
    writeFileSync(join(knowledgeDir, "index.json"), "{broken");
    const failed = (await request({ op: "knowledge-save", requestId: "k4", knowledge: { ...knowledge, text: "別の本文" } })).response;
    const coded = z.strictObject({ ok: z.literal(false), code: z.string(), message: z.string() }).parse(failed);
    assert.equal(coded.code, "KNOWLEDGE_INVALID");
    assert.equal(JSON.stringify(failed).includes(stack.dir), false);
    assert.equal(JSON.stringify(failed).includes(tmpdir()), false);
    // A failure to start work (an update is pending, or anything unexpected) crosses only as a
    // known code with its fixed message, never the thrown message.
    const secret = `${stack.dir}/knowledge token=sk-secret-123`;
    const original = stack.base.beginUpdateWork;
    try {
      for (const [thrown, code] of [[Object.assign(Error(secret), { code: "UPDATE_PENDING" }), "UPDATE_PENDING"], [Object.assign(Error(secret), { code: "EACCES" }), "KNOWLEDGE_WRITE_FAILED"], [Error(secret), "KNOWLEDGE_WRITE_FAILED"]] as const) {
        stack.base.beginUpdateWork = () => { throw thrown; };
        const response = (await request({ op: "knowledge-save", requestId: `u-${code}`, knowledge: { ...knowledge, text: "更新中の本文" } })).response;
        const parsed = z.strictObject({ ok: z.literal(false), code: z.literal(code), message: z.string().min(1) }).parse(response);
        assert.equal(JSON.stringify(parsed).includes("sk-secret"), false);
        assert.equal(JSON.stringify(parsed).includes(stack.dir), false);
      }
    } finally { stack.base.beginUpdateWork = original; }
    conn.ws.close();
  } finally { await stack.close(); }
});
test("extension-scoped connections receive only their own session events", async () => {
  const stack = await replyStack();
  try {
    const { conn, request } = await extensionDevice(stack, "owner");
    const plain = Created.parse((await stack.management({ op: "create", requestId: "plain", cwd: stack.dir, title: "Plain" })).response.value);
    const own = await boundSession(stack);
    const seen = (await request({ op: "list" })).events;
    assert.equal(seen.some(event => event.session?.id === plain.id), false);
    assert.ok(seen.some(event => event.session?.id === own.id));
    assert.equal(seen.some(event => event.type === "output" || event.type === "reset"), false);
    conn.ws.close();
  } finally { await stack.close(); }
});
test("stored Chrome profile devices load as extension-scoped", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "se-scope-migrate-")));
  const token = "c".repeat(64);
  fs.writeFileSync(join(dir, "terminal-devices.json"), JSON.stringify({ secret: b64(nacl.box.keyPair().secretKey), devices: [{ id: "legacy-principal", token, label: "Chrome profile" }] }), { mode: 0o600 });
  let calls = 0;
  const server = createTerminalServer({ manager: fakeManager(async () => { calls++; return { ok: true, value: null }; }), userData: dir, staticRoot: dir });
  await server.start();
  try {
    const conn = await connect(server, server.createOffer(), token, EXTENSION_ORIGIN);
    assert.equal((await conn.next()).type, "ready");
    conn.ws.send(seal({ type: "request", n: 1, id: "1", command: { op: "create", appId: "app", requestId: "x", cwd: dir, title: "X" } }, conn.key));
    const response = await conn.next();
    assert.equal(Coded.parse(response.response).code, "UNAUTHORIZED");
    assert.equal(calls, 0);
    conn.ws.close();
    const saved = z.looseObject({ devices: z.array(z.looseObject({ id: z.string(), scope: z.string().optional() })) }).parse(JSON.parse(fs.readFileSync(join(dir, "terminal-devices.json"), "utf8")));
    assert.equal(saved.devices.find(d => d.id === "legacy-principal")?.scope, "extension");
  } finally { await server.stop(); rmSync(dir, { recursive: true, force: true }); }
});

const Bootstrapped = z.looseObject({ connectionId: z.string(), secret: z.string() });
test("background connections receive no session output", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "se-background-events-")));
  const writers = new Map<string, (data: string) => void>();
  let next = 0;
  const base = createSessionManager({ cwd: dir, shell: "/bin/zsh", spawn: () => { const key = String(++next); let exit: ((event: PtyExit) => void) | undefined; return { onData(fn) { writers.set(key, fn); }, onExit(fn) { exit = fn; }, write(data) { writers.get(key)?.(data); }, resize() {}, kill() { exit?.({ exitCode: 0 }); } }; } });
  const manager = createReplyManager({ manager: base, userData: dir, defaultDirectory: dir, chooseDirectory: async () => dir });
  let server: TerminalServer | undefined;
  const extensionBridge = createExtensionBridge({
    profile: dir,
    getProviders: () => ({ start: async () => {}, stop: async () => {}, status: () => ({ state: "ready", generation: "g1" }), subscribeStatus: () => () => {}, registerConnection: async ({ connectionId }: { connectionId: string; secret: string }) => ({ connectionId, generation: "g1", wsUrl: "ws://127.0.0.1:1/ws" }) }),
    getDescriptor: () => ({ instanceId: manager.appId, endpoint: server ? endpointOf(server) : "", publicKey: "" }),
    issueDevice: (principal: string) => { if (!server) throw new Error("server missing"); return server.issueExtensionDevice(principal); },
    captures: { capture: unused("capture") },
    getManager: () => manager,
  });
  server = createTerminalServer({ manager, userData: dir, staticRoot: dir, extensionBridge, management: { token: MANAGEMENT_TOKEN, status: () => ({}), stop: async () => {} } });
  await server.start();
  const management = await connect(server, server.createOffer(), undefined, EXTENSION_ORIGIN, { managementToken: MANAGEMENT_TOKEN });
  try {
    assert.equal((await management.next()).type, "ready");
    const ask = requester(management, manager.appId);
    const boot = await ask({ op: "extension-bootstrap", instanceId: manager.appId });
    assert.equal(boot.response.ok, true);
    const identity = Bootstrapped.parse(boot.response.value);
    const background = await connect(server, server.createOffer(), undefined, EXTENSION_ORIGIN, { connectionId: identity.connectionId, backgroundToken: identity.secret });
    assert.equal((await background.next()).type, "ready");
    const plain = Created.parse((await ask({ op: "create", requestId: "plain", cwd: dir, title: "Plain" })).response.value);
    const typed = await ask({ op: "input", sessionId: plain.id, generation: plain.generation, data: "SECRET-OUTPUT" });
    assert.equal(typed.response.ok, true);
    await new Promise(resolve => setTimeout(resolve, 100));
    const after = await ask({ op: "list" });
    assert.ok([...typed.events, ...after.events].some(event => event.type === "output"));
    const leaked: ServerMessage[] = [];
    for (let i = 0; i < 8; i++) { const m = await Promise.race([background.next(), new Promise<null>(resolve => setTimeout(() => resolve(null), 20))]); if (m) leaked.push(m); else break; }
    assert.deepEqual(leaked.filter(m => m.type === "event").map(m => EventFrame.parse(m).event.type), []);
    background.ws.close();
  } finally { management.ws.close(); await server.stop(); await manager.shutdown(); rmSync(dir, { recursive: true, force: true }); }
});
