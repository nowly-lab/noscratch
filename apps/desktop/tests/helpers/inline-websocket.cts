// Browser-compatible WebSocket using the actual encrypted local server.
import { createRequire } from "node:module";
import { LEGACY_EXTENSION_ID } from "../../../../packages/slack-terminal-runtime/src/extension-origins.cjs";
const EXTENSION_ORIGIN = "chrome-extension://" + LEGACY_EXTENSION_ID;

// `ws` ships no type declarations in this workspace; its constructor is loaded and shape-checked.
export interface NodeWebSocket {
  readonly readyState: number;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}
// The constructor's result is checked as a NodeWebSocket where it is created.
type NodeWebSocketConstructor = new (url: string, options: { origin: string }) => unknown;

function isWebSocketConstructor(value: unknown): value is NodeWebSocketConstructor {
  return typeof value === "function";
}
function isNodeWebSocket(value: unknown): value is NodeWebSocket {
  return typeof value === "object" && value !== null && "readyState" in value && typeof value.readyState === "number" && "send" in value && typeof value.send === "function" && "close" in value && typeof value.close === "function";
}

const ws: unknown = createRequire(__filename)("ws");
if (!isWebSocketConstructor(ws)) throw new TypeError("ws did not export a WebSocket constructor");
const WebSocket: NodeWebSocketConstructor = ws;

export function createWebSocketFactory(): (url: string) => NodeWebSocket {
  return url => {
    const socket = new WebSocket(url, { origin: EXTENSION_ORIGIN });
    if (!isNodeWebSocket(socket)) throw new TypeError("ws constructed an unexpected WebSocket");
    return socket;
  };
}
