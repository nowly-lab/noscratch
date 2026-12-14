import type { Identity, LocalBridge, Transport } from "./types";
export async function initializeBridge(bridge: Pick<LocalBridge, "initialize">, retryMs = 1000): Promise<Identity> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      bridge.initialize(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("Initial desktop handshake stalled"), {code:"INITIALIZE_RETRY"})), retryMs);
      }),
    ]);
  } catch (error) {
    if ((error as {code?:string}).code !== "INITIALIZE_RETRY") throw error;
    return bridge.initialize();
  } finally {
    if (timer) clearTimeout(timer);
  }
}
export async function createTransport(): Promise<Transport> {
  const bridge = window.noscratch;
  // The terminal UI runs only inside the Noscratch Mac app; web pages show a status chip instead.
  if (!bridge) throw Error("Noscratch アプリの中で開いてください。");
  const identity: Identity = { appId: "", clientId: "", cwd: "" };
  const states = new Set<(state: string) => void>();
  let state = "connecting";
  const off = bridge.onState(next => {
    if (next.identity) Object.assign(identity, next.identity);
    state = next.state;
    for (const listener of states) listener(state);
  });
  const publish = (next: string) => {
    state = next;
    for (const listener of states) listener(state);
  };
  const transport: Transport = {
    identity,
    request: (c) => bridge.request(c),
    subscribe: (fn) => bridge.subscribe(fn),
    onState(fn) {
      states.add(fn);
      fn(state);
      return () => { states.delete(fn); };
    },
    close() { off(); states.clear(); void bridge.disconnect(); },
  };
  // Return the transport before IPC initialization finishes so the renderer
  // can subscribe to connecting/ready/blocked events during the first launch.
  void initializeBridge(bridge).then(initial => {
    if (!identity.appId) Object.assign(identity, initial);
    if (state === "connecting") publish("ready");
  }).catch(() => {
    // Main owns retry/blocked-state policy. Retain its state subscription so a
    // recoverable first handshake can later deliver identity and ready.
    if (state === "connecting") publish("disconnected");
  });
  return transport;
}
