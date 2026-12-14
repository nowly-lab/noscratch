// Fake `codex` CLI for terminal-codex-process.test: answers `mcp list`, the private app-server
// protocol over a unix WebSocket, and `queue` requests. The test writes a two-line launcher that
// requires this compiled module, plus fake-codex.json beside it with the fixture directory.
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { createRequire } from "node:module";
import { z } from "zod";

// Instances, constructor results and listener arguments come from untyped `ws` code, so each is
// checked where it crosses into this fixture; only the members used are claimed.
interface WsSocket {
  on(event: "open" | "message", listener: (...args: unknown[]) => void): unknown;
  send(data: string): void;
}
interface WsServer {
  readonly clients: Iterable<unknown>;
  on(event: "connection", listener: (socket: unknown) => void): unknown;
}
interface WsModule {
  new (url: string): unknown;
  WebSocketServer: new (options: { server: http.Server }) => unknown;
}

// `ws` ships no type declarations in this workspace; its exports are shape-checked.
function isWsModule(value: unknown): value is WsModule {
  return typeof value === "function" && "WebSocketServer" in value && typeof value.WebSocketServer === "function";
}
function isWsSocket(value: unknown): value is WsSocket {
  return typeof value === "object" && value !== null && "on" in value && typeof value.on === "function" && "send" in value && typeof value.send === "function";
}
function isIterable(value: unknown): value is Iterable<unknown> {
  return typeof value === "object" && value !== null && Symbol.iterator in value && typeof value[Symbol.iterator] === "function";
}
function isWsServer(value: unknown): value is WsServer {
  return typeof value === "object" && value !== null && "on" in value && typeof value.on === "function" && "clients" in value && isIterable(value.clients);
}
function socket(value: unknown): WsSocket {
  if (!isWsSocket(value)) throw new TypeError("ws returned an unexpected socket");
  return value;
}

const Config = z.strictObject({ dir: z.string() });
const Frame = z.object({ id: z.number().optional(), method: z.string().optional() });

const script = process.argv[1];
if (script === undefined) throw new Error("fake codex launched without a script path");
const { dir } = Config.parse(JSON.parse(fs.readFileSync(path.join(path.dirname(script), "fake-codex.json"), "utf8")));
const ws: unknown = createRequire(__filename)("ws");
if (!isWsModule(ws)) throw new TypeError("ws did not export WebSocket and WebSocketServer");
const W: WsModule = ws;
const threadId = "11111111-1111-1111-1111-111111111111";

const args = process.argv.slice(2);
const config: (string | undefined)[] = [];
while (args[0] === "-c") { args.shift(); config.push(args.shift()); }
const last = args.at(-1) ?? "";
const socketPath = (args[2] ?? "").slice(7);
if (args[0] === "mcp") {
  console.log(JSON.stringify(config.length ? [{ name: "noscratch", enabled: true, transport: { type: "streamable_http", url: "http://127.0.0.1:9/mcp", bearer_token_env_var: "NOSCRATCH_MCP_TOKEN" } }] : []));
  process.exit(0);
}
if (args[0] === "queue" && ["fast-failure", "fail-after-turn"].includes(last)) {
  const s = socket(new W("ws+unix://" + socketPath + ":/"));
  s.on("open", () => { s.send(JSON.stringify({ method: "test-failed-turn" })); setTimeout(() => process.exit(last === "fail-after-turn" ? 1 : 0), 80); });
} else if (args[0] === "queue") {
  fs.appendFileSync(path.join(dir, "queue.jsonl"), JSON.stringify(args) + "\n");
  if (["fail", "concurrent-hold"].includes(last)) process.exit(last === "fail" ? 1 : 0);
  const s = socket(new W("ws+unix://" + socketPath + ":/"));
  s.on("open", () => { s.send(JSON.stringify({ method: "test-completed-turn" })); setTimeout(() => process.exit(0), 20); });
}
if (args[0] !== "queue") {
  const httpServer = http.createServer();
  const server: unknown = new W.WebSocketServer({ server: httpServer });
  if (!isWsServer(server)) throw new TypeError("ws returned an unexpected server");
  httpServer.listen(socketPath);
  server.on("connection", connection => { const s = socket(connection); s.on("message", raw => {
    const r = Frame.parse(JSON.parse(String(raw)));
    if (r.method === "test-failed-turn" || r.method === "test-completed-turn") {
      for (const entry of server.clients) {
        const client = socket(entry);
        client.send(JSON.stringify({ method: "turn/started", params: { threadId } }));
        client.send(JSON.stringify({ method: "turn/completed", params: { threadId, turn: { status: r.method === "test-failed-turn" ? "failed" : "completed" } } }));
      }
      return;
    }
    if (r.id) {
      s.send(JSON.stringify({ id: r.id, result: r.method === "config/read" ? { config: { mcp_servers: { noscratch: { enabled: true, url: "http://127.0.0.1:9/mcp", bearer_token_env_var: "NOSCRATCH_MCP_TOKEN" } } } } : {} }));
      if (r.method === "config/read") return;
      s.send(JSON.stringify({ method: "thread/started", params: { thread: { id: threadId, cwd: dir, ephemeral: false } } }));
      s.send(JSON.stringify({ method: "turn/started", params: { threadId } }));
      s.send(JSON.stringify({ method: "turn/completed", params: { threadId, turn: { status: "completed" } } }));
    }
  }); });
}
