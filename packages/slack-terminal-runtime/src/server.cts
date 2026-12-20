import * as http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { randomUUID, randomBytes, timingSafeEqual } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";
import { z } from "zod";
import { nacl, b64, bytes, seal, open } from "./crypto.cjs";
import { isAllowedExtensionOrigin } from "./extension-origins.cjs";
import { errorCode, errorMessage } from "./errors.cjs";
import type { ExtensionBridge } from "./extension-bridge.cjs";
import { Command, MANAGEMENT_EVENT_TYPES, MANAGEMENT_FRAME_BYTES, Session } from "./contracts.cjs";
import type { ReplyControl } from "./reply-control.cjs";
import type { Response, ServerEvent } from "./types.cjs";
const text = z.string().min(1).max(256);
const Hello = z.strictObject({ type: z.literal("hello"), publicKey: text });
const Auth = z.strictObject({
  type: z.literal("auth"),
  challenge: text,
  offer: text.optional(),
  deviceToken: text.optional(),
  managementToken: text.optional(),
  backgroundToken: text.optional(),
  connectionId: text.optional(),
  label: z.string().max(80).optional(),
});
const Request = z.strictObject({
  type: z.literal("request"),
  n: z.number().int().positive(),
  id: text,
  command: z.object({}).passthrough(),
});
const Stored = z.strictObject({
  secret: text,
  lastPort: z.number().int().min(1).max(65535).optional(),
  devices: z.array(z.strictObject({ id: text, token: text, label: z.string().max(80), scope: z.literal("extension").optional() })).max(64),
});
type Device = { id: string; token: string; label?: string; scope?: "extension"; management?: boolean; background?: boolean; connectionId?: string };
type Connection = {
  id: string;
  key: Uint8Array | null;
  auth: Device | null;
  challenge: string;
  received: number;
  sent: number;
  alive: boolean;
  chain: Promise<void>;
  pending: number;
};
export type ServerManager = {
  appId: string;
  defaultCwd?: string;
  subscribe(listener: (event: ServerEvent) => void): () => void;
  disconnect(clientId: string): void;
  request(clientId: string, command: unknown, principal?: string): Promise<Response>;
  // Whether the session is a reply that this principal started (extension-scoped devices).
  ownsReply?(sessionId: string, principal: string): boolean;
  beginUpdateWork(): () => void;
  prepareUpdate(): Promise<{ status: string; code?: string }>;
};
export type ServerManagement = { token: string; status(): object | undefined; stop(): Promise<void> };
export type ServerStatus = { running: boolean; lan: boolean; port: number; endpoint: string | null; urls: string[]; error: string | null };
export type TerminalServerOptions = {
  manager: ServerManager;
  userData: string;
  staticRoot: string;
  now?: () => number;
  offerTTL?: number;
  preferredPort?: number;
  management?: ServerManagement;
  handleMcp?: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> | void;
  extensionBridge?: ExtensionBridge;
  replyControl?: ReplyControl;
};
const managementEvents = new Set<string>(MANAGEMENT_EVENT_TYPES);
const managementCommands = new Set(["reply-list", "pending-send-confirm", "pending-send-attach", "pending-send-detach", "pending-send-cancel", "reply-focus-tab"]);
// A device issued through extension bootstrap may only do what the owned extension does.
// It never creates shells, types into sessions or reads other sessions' output.
const extensionCommands = new Set(["list", "reply-start", "stop", "reply-preferences", "reply-readiness", "knowledge-start"]);
// Chrome profile devices stored before scopes existed are extension bootstrap devices.
const EXTENSION_DEVICE_LABEL = "Chrome profile";
const ListValue = z.strictObject({ appId: z.string(), sessions: z.array(Session) });
// WebSocket Origin headers carry no trailing slash.
const isWsExtensionOrigin = (origin: string | undefined): boolean => !!origin && !origin.endsWith("/") && isAllowedExtensionOrigin(origin);
const staticFiles = new Map([["/", "index.html"], ["/renderer.js", "renderer.js"], ["/style.css", "style.css"]]);
const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
const equal = (a: unknown, b: unknown): boolean =>
  typeof a === "string" &&
  typeof b === "string" &&
  a.length === b.length &&
  timingSafeEqual(Buffer.from(a), Buffer.from(b));
export type TerminalServer = ReturnType<typeof createTerminalServer>;
export function createTerminalServer({
  manager,
  userData,
  staticRoot,
  now = Date.now,
  offerTTL = 120000,
  preferredPort,
  management,
  handleMcp,
  extensionBridge,
  replyControl,
}: TerminalServerOptions) {
  fs.mkdirSync(userData, { recursive: true, mode: 0o700 });
  const file = path.join(userData, "terminal-devices.json");
  let stored: z.infer<typeof Stored>;
  if (fs.existsSync(file)) {
    if (fs.lstatSync(file).isSymbolicLink() || fs.statSync(file).size > 65536)
      throw Error("Unsafe device store");
    stored = Stored.parse(JSON.parse(fs.readFileSync(file, "utf8")));
    for (const device of stored.devices) if (device.label === EXTENSION_DEVICE_LABEL && !device.scope) device.scope = "extension";
    fs.chmodSync(file, 0o600);
  } else stored = { secret: b64(nacl.box.keyPair().secretKey), devices: [] };
  const keys = nacl.box.keyPair.fromSecretKey(bytes(stored.secret, 32));
  const save = () => {
    const temp = file + "." + randomUUID();
    fs.writeFileSync(temp, JSON.stringify(stored), { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, file);
  };
  save();
  const offers = new Map<string, { expires: number }>(),
    connections = new Map<WebSocket, Connection>();
  let host: http.Server | null = null,
    wss: WebSocketServer | null = null,
    port = 0,
    lan = false,
    error: string | null = null,
    heartbeat: ReturnType<typeof setInterval> | undefined;
  let origins = new Set<string>();
  const status = (): ServerStatus => ({
    running: !!host && port > 0,
    lan,
    port,
    endpoint: port ? `ws://127.0.0.1:${port}/terminal` : null,
    urls: [...origins],
    error,
  });
  function send(ws: WebSocket, value: object) {
    const c = connections.get(ws);
    if (!c?.key || ws.readyState !== 1) return;
    if (ws.bufferedAmount > 2 * 1024 * 1024) {
      ws.close(1013);
      return;
    }
    ws.send(seal(c.auth ? { ...value, n: ++c.sent } : value, c.key));
  }
  const unsubscribe = manager.subscribe((event) => {
    // Management events (reply data) go only to the Mac app; extension-scoped devices get their own
    // reply sessions and removals; background connections (the extension capture channel) get none.
    const managementOnly = managementEvents.has(event.type);
    for (const [ws, c] of connections) if (c.auth && !c.auth.background && (!managementOnly || c.auth.management) && (c.auth.scope !== "extension" || extensionSees(c.auth, event))) send(ws, { type: "event", event });
  });
  const ownsReply = (sessionId: unknown, principal: string) => typeof sessionId === "string" && manager.ownsReply?.(sessionId, principal) === true;
  // Extension-scoped connections see their own reply sessions and removals, never output.
  function extensionSees(auth: Device, event: ServerEvent): boolean {
    if (event.type === "session") return ownsReply(event.session.id, auth.id);
    return event.type === "removed";
  }
  function extensionRefusal(auth: Device, op: string | undefined, command: object): Response | null {
    if (auth.scope !== "extension") return null;
    // The 0.6.11 right-click save, removed in 0.6.14: the extension says this to the person.
    if (op === "knowledge-save") return { ok: false, code: "EXTENSION_UPDATE_REQUIRED", message: "右クリックからの保存は終わりました。Chrome拡張を更新して、メッセージのしおりボタンから保存してください。" };
    if (op === undefined || !extensionCommands.has(op)) return { ok: false, code: "UNAUTHORIZED", message: "Extension devices cannot run this command" };
    if (op === "stop" && !ownsReply("sessionId" in command ? command.sessionId : undefined, auth.id)) return { ok: false, code: "UNAUTHORIZED", message: "Extension devices can stop only their own replies" };
    return null;
  }
  function extensionView(auth: Device, op: string | undefined, response: Response): Response {
    if (auth.scope !== "extension" || op !== "list" || !response.ok) return response;
    const listed = ListValue.safeParse(response.value);
    if (!listed.success) return { ok: false, code: "UNAUTHORIZED", message: "Unexpected session list" };
    return { ...response, value: { ...listed.data, sessions: listed.data.sessions.filter(s => ownsReply(s.id, auth.id)) } };
  }
  async function replyCommand(auth: Device, raw: object): Promise<Response> {
    if (!auth.management) return { ok: false, code: "UNAUTHORIZED", message: "Unauthorized management" };
    const parsed = Command.safeParse(raw);
    if (!parsed.success) return { ok: false, code: "INVALID_REQUEST", message: "Invalid command" };
    const command = parsed.data;
    if (command.appId !== manager.appId) return { ok: false, code: "STALE_APP", message: "Macアプリに再接続してください。" };
    if (!replyControl) return { ok: false, code: "UPGRADE_REQUIRED", message: "Noscratchアプリを更新してください。" };
    if (command.op === "reply-list") return replyControl.list();
    if (command.op === "pending-send-confirm") return replyControl.confirm(command);
    if (command.op === "pending-send-attach") return replyControl.attach(command);
    if (command.op === "pending-send-detach") return replyControl.detach(command);
    if (command.op === "pending-send-cancel") return replyControl.cancel(command);
    if (command.op === "reply-focus-tab") return replyControl.focusTab(command.sessionId);
    return { ok: false, code: "INVALID_REQUEST", message: "Invalid command" };
  }
  function revealCommand(raw: object): Response {
    const parsed = Command.safeParse(raw);
    if (!parsed.success || parsed.data.op !== "reply-reveal") return { ok: false, code: "INVALID_REQUEST", message: "Invalid command" };
    if (parsed.data.appId !== manager.appId) return { ok: false, code: "STALE_APP", message: "Macアプリに再接続してください。" };
    if (!replyControl) return { ok: false, code: "UPGRADE_REQUIRED", message: "Noscratchアプリを更新してください。" };
    return replyControl.reveal(parsed.data);
  }
  function createOffer(address = "127.0.0.1"): { url: string; expires: number } {
    if (!port) throw Error("Browser listener unavailable");
    const origin = `http://${address}:${port}`;
    if (!origins.has(origin)) throw Error("Address not enabled");
    for (const [id, o] of offers) if (o.expires <= now()) offers.delete(id);
    if (offers.size >= 16) {
      const oldest = offers.keys().next();
      if (!oldest.done) offers.delete(oldest.value);
    }
    const offer = randomBytes(32).toString("hex");
    offers.set(offer, { expires: now() + offerTTL });
    const payload = {
      offer,
      publicKey: b64(keys.publicKey),
      endpoint: origin.replace("http:", "ws:") + "/terminal",
    };
    return {
      url: origin + "/#" + Buffer.from(JSON.stringify(payload)).toString("base64url"),
      expires: now() + offerTTL,
    };
  }
  async function start(): Promise<ServerStatus> {
    if (host) return status();
    error = null;
    const addresses = ["127.0.0.1"];
    if (lan)
      for (const entries of Object.values(os.networkInterfaces()))
        for (const x of entries || [])
          if (x.family === "IPv4" && !x.internal) addresses.push(x.address);
    const server = http.createServer((req, res) => {
      const origin = `http://${req.headers.host}`;
      if (!origins.has(origin)) {
        res.writeHead(403);
        res.end();
        return;
      }
      if (req.url === "/mcp" && handleMcp) {
        void handleMcp(req,res);
        return;
      }
      if (req.method !== "GET") {
        res.writeHead(405);
        res.end();
        return;
      }
      const name = req.url === undefined ? undefined : staticFiles.get(req.url);
      if (!name) {
        res.writeHead(404);
        res.end();
        return;
      }
      const headers = {
        "Content-Type": name.endsWith(".js")
          ? "text/javascript"
          : name.endsWith(".css")
            ? "text/css"
            : "text/html",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy":
          "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
      };
      fs.readFile(path.join(staticRoot, name), (err, data) => {
        res.writeHead(err ? 404 : 200, headers);
        res.end(err ? "Not built" : data);
      });
    });
    host = server;
    server.maxConnections = 96;
    server.headersTimeout = 10000;
    server.requestTimeout = 10000;
    // A 40,000-character send, JSON-escaped, encrypted and base64-encoded, must fit in one frame.
    const socketServer = new WebSocketServer({ noServer: true, maxPayload: MANAGEMENT_FRAME_BYTES, perMessageDeflate: false });
    wss = socketServer;
    server.on("upgrade", (req, socket, head) => {
      if (
        req.url !== "/terminal" ||
        !origins.has(`http://${req.headers.host}`) ||
        (!origins.has(req.headers.origin ?? "") && !isWsExtensionOrigin(req.headers.origin)) ||
        connections.size >= 32
      ) {
        socket.destroy();
        return;
      }
      socketServer.handleUpgrade(req, socket, head, (ws) => socketServer.emit("connection", ws, req));
    });
    socketServer.on("connection", (ws: WebSocket, request: http.IncomingMessage) => {
      const c: Connection = {
        id: randomUUID(),
        key: null,
        auth: null,
        challenge: randomBytes(32).toString("hex"),
        received: 0,
        sent: 0,
        alive: true,
        chain: Promise.resolve(),
        pending: 0,
      };
      connections.set(ws, c);
      const timeout = setTimeout(() => ws.close(1008), 10000);
      timeout.unref();
      ws.on("error", () => {});
      ws.on("pong", () => {
        c.alive = true;
      });
      ws.on("close", () => {
        clearTimeout(timeout);
        manager.disconnect(c.id);
        connections.delete(ws);
      });
      ws.on("message", (raw) => {
        if (++c.pending > 64) {
          ws.close(1008);
          return;
        }
        c.chain = c.chain
          .then(async () => {
            if (ws.readyState !== 1) return;
            if (!c.key) {
              const hello: unknown = JSON.parse(raw.toString());
              const h = Hello.parse(hello);
              c.key = nacl.box.before(bytes(h.publicKey, 32), keys.secretKey);
              send(ws, { type: "challenge", challenge: c.challenge });
              return;
            }
            const frame = open(raw.toString(), c.key);
            if (!c.auth) {
              const a = Auth.parse(frame);
              if (!equal(a.challenge, c.challenge)) throw Error("Challenge");
              let device: Device | null | undefined;
              if (a.offer) {
                const o = offers.get(a.offer);
                if (!o || o.expires <= now() || stored.devices.length >= 64) throw Error("Offer");
                const created = {
                  id: randomUUID(),
                  token: randomBytes(32).toString("hex"),
                  label: a.label || "Browser",
                };
                device = created;
                stored.devices.push(created);
                try {
                  save();
                } catch (e) {
                  stored.devices.pop();
                  throw e;
                }
                offers.delete(a.offer);
              } else if (management && equal(management.token, a.managementToken)) {
                device = {id:'local-management',token:management.token,label:'Local management',management:true};
              } else if (a.backgroundToken && isWsExtensionOrigin(request.headers.origin)) {
                device = extensionBridge?.authenticate(a.connectionId, a.backgroundToken);
              } else device = stored.devices.find((d) => equal(d.token, a.deviceToken));
              if (!device) throw Error("Unauthorized");
              c.auth = device;
              clearTimeout(timeout);
              send(ws, {
                type: "ready",
                appId: manager.appId,
                cwd: manager.defaultCwd || "",
                clientId: c.id,
                deviceId: device.id,
                deviceToken: device.token,
              });
              return;
            }
            const r = Request.parse(frame);
            if (r.n !== c.received + 1) throw Error("Replay");
            c.received = r.n;
            const auth = c.auth;
            const op = typeof r.command.op === 'string' ? r.command.op : undefined;
            if (op === 'service-status' || op === 'service-stop' || op === 'service-prepare-update') {
              if (!auth.management || !management || r.command.instanceId !== manager.appId) throw Error('Unauthorized management');
              const admission = op === 'service-prepare-update' ? await manager.prepareUpdate() : null;
              send(ws, {type:'response',id:r.id,response:{ok:true,value:{...management.status(),...(admission || {})}}});
              if (admission?.status === 'ready') setImmediate(() => { void management.stop().catch((error: unknown) => console.error('[noscratch-service] update stop failed', errorMessage(error))); });
              if (op === 'service-stop') setImmediate(() => { void management.stop().catch((error: unknown) => console.error('[noscratch-service] stop failed', errorMessage(error))); });
              return;
            }
            if (op === 'extension-bootstrap' || op === 'extension-read-thread' || op === 'reply-capture' || op === 'reply-resume' || op === 'reply-rebind') {
              if (r.command.instanceId !== manager.appId) throw Error('Stale runtime');
              let response, release: (() => void) | undefined;
              try {
                release = manager.beginUpdateWork();
                if (!extensionBridge) throw TypeError('Extension bridge unavailable');
                let value;
                if (op === 'reply-capture') value = await extensionBridge.capture(auth, r.command);
                else if (op === 'reply-resume') value = await extensionBridge.resume(auth, r.command);
                else if (op === 'reply-rebind') value = await extensionBridge.rebind(auth, r.command);
                else {
                  if (!auth.management) throw Error('Unauthorized bootstrap');
                  value = op === 'extension-bootstrap'
                    ? await extensionBridge.bootstrap(r.command.identity)
                    : await extensionBridge.readThread(r.command);
                }
                response = {ok:true,value};
              } catch (error) { const message = errorMessage(error); response = {ok:false,code:codeOf(error) || (['NOT_READY','TARGET_MISMATCH','AUTH_FAILED','CAPABILITY_UNAVAILABLE'].includes(message ?? '') ? message : 'CAPTURE_UNAVAILABLE'),message}; } finally { release?.(); }
              send(ws,{type:'response',id:r.id,response});
              return;
            }
            if (op === "reply-reveal") {
              // The browser's status chip asks the Mac app to come forward; only the app hears it.
              send(ws, { type: "response", id: r.id, response: revealCommand(r.command) });
              return;
            }
            if (op !== undefined && managementCommands.has(op)) {
              send(ws, { type: "response", id: r.id, response: await replyCommand(auth, r.command) });
              return;
            }
            if (auth.background) throw Error('Background cannot operate sessions');
            const refusal = extensionRefusal(auth, op, r.command);
            if (refusal) { send(ws, { type: "response", id: r.id, response: refusal }); return; }
            const response = extensionView(auth, op, await manager.request(c.id, r.command, auth.id));
            if (!auth.management && !stored.devices.some((d) => d.id === auth.id)) return;
            send(ws, { type: "response", id: r.id, response });
          })
          .catch(() => ws.close(1008, "Authentication or protocol error"))
          .finally(() => {
            c.pending--;
          });
      });
    });
    try {
      const bind = (p: number) =>
        new Promise<void>((resolve, reject) => {
          const failed = (e: Error) => {
            server.off("listening", ready);
            reject(e);
          };
          const ready = () => {
            server.off("error", failed);
            resolve();
          };
          server.once("error", failed);
          server.once("listening", ready);
          server.listen(p, lan ? "0.0.0.0" : "127.0.0.1");
        });
      try {
        await bind(preferredPort ?? stored.lastPort ?? 0);
      } catch (e) {
        if (errorCode(e) !== "EADDRINUSE" || !(preferredPort ?? stored.lastPort)) throw e;
        await bind(0);
      }
      const address = server.address();
      if (!address || typeof address === "string") throw Error("Browser listener unavailable");
      port = address.port;
      stored.lastPort = port;
      save();
      origins = new Set(addresses.map((address) => `http://${address}:${port}`));
      heartbeat = setInterval(() => {
        for (const [ws, c] of connections) {
          if (!c.alive) {
            ws.terminate();
            continue;
          }
          c.alive = false;
          ws.ping();
        }
      }, 15000);
      heartbeat.unref();
      let device = stored.devices.find(d => d.id === "local-chrome-extension");
      if (!device) {
        device = { id: "local-chrome-extension", token: randomBytes(32).toString("hex"), label: "Local Chrome extension" };
        if (stored.devices.length >= 64) throw Error("Device limit");
        stored.devices.push(device);
        save();
      }
      const descriptor = path.join(userData, "extension-connection.json");
      const temporary = descriptor + "." + randomUUID();
      fs.writeFileSync(temporary, JSON.stringify({ endpoint: status().endpoint, publicKey: b64(keys.publicKey), deviceToken: device.token, pid: process.pid }), { flag: "wx", mode: 0o600 });
      fs.renameSync(temporary, descriptor);
      return status();
    } catch (e) {
      error = "Cannot start browser listener";
      await closeListener();
      throw e;
    }
  }
  async function closeListener() {
    clearInterval(heartbeat);
    const descriptor = path.join(userData, "extension-connection.json");
    try {
      const owner: unknown = JSON.parse(fs.readFileSync(descriptor, "utf8"));
      if (field(owner, "pid") === process.pid) fs.unlinkSync(descriptor);
    } catch (e) { if (errorCode(e) !== "ENOENT") throw e; }
    for (const ws of connections.keys()) ws.terminate();
    const socketServer = wss, server = host;
    if (socketServer) await new Promise<void>((resolve) => socketServer.close(() => resolve()));
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    host = null;
    wss = null;
    port = 0;
    origins.clear();
    offers.clear();
  }
  return {
    start,
    status,
    createOffer,
    issueExtensionDevice(principal: string): { id: string; token: string; label: string } {
      let device=stored.devices.find(d=>d.id===principal);
      if(!device){
        if(stored.devices.length>=64)throw Error('Device limit');
        device={id:principal,token:randomBytes(32).toString('hex'),label:EXTENSION_DEVICE_LABEL,scope:'extension'};
        stored.devices.push(device);save();
      }else if(device.scope!=='extension'){device.scope='extension';save();}
      return {id:device.id,token:device.token,label:device.label};
    },
    listDevices: () => stored.devices.map(({ id, label }) => ({ id, label })),
    revoke(id: string) {
      const prior = stored.devices;
      stored.devices = prior.filter((d) => d.id !== id);
      try {
        save();
      } catch (e) {
        stored.devices = prior;
        throw e;
      }
      for (const [ws, c] of connections)
        if (c.auth?.id === id) {
          manager.disconnect(c.id);
          ws.close(1008, "Revoked");
        }
    },
    async setLan(value: boolean) {
      await closeListener();
      lan = value;
      return start();
    },
    async stop() {
      await closeListener();
      unsubscribe();
    },
  };
}
// Bridge failures may carry non-string codes; they are relayed unchanged.
function codeOf(error: unknown): unknown {
  return field(error, "code");
}
