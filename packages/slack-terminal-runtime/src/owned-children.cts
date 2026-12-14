import type * as NodePty from "node-pty";
import type { Disposable, Pty, PtyExit, SpawnPty, SpawnReply } from "./types.cjs";
function isNodePty(value: unknown): value is Pick<typeof NodePty, "spawn"> {
  return typeof value === "object" && value !== null && "spawn" in value && typeof value.spawn === "function";
}
// node-pty is a native host dependency; load it only when a PTY is spawned.
export function loadPtySpawn(): SpawnPty {
  const loaded: unknown = require("node-pty");
  if (!isNodePty(loaded)) throw Error("Unsupported node-pty module");
  return loaded.spawn;
}
export const isDisposable = (value: Disposable | void): value is Disposable =>
  typeof value === "object" && value !== null;
type OwnedEntry = { closed: Promise<void>; error: unknown; terminate(): void };
export type ChildOwner = {
  spawnPty(spawn?: SpawnPty): SpawnPty;
  spawnReply(spawn: SpawnReply): SpawnReply;
  stop(): Promise<void>;
};
// Retain actual child handles. Descriptor PIDs are never termination targets.
export function createChildOwner(): ChildOwner {
  const children = new Set<OwnedEntry>();
  function own(child: Pty): Pty {
    let timer: NodeJS.Timeout | undefined,
      exited = false,
      terminating = false,
      complete: () => void = () => {},
      subscription: Disposable | void = undefined;
    const listeners = new Set<(event: PtyExit) => void>(),
      closed = new Promise<void>((resolve) => {
        complete = resolve;
      });
    const entry: OwnedEntry = { closed, error: null, terminate };
    children.add(entry);
    function finish(event: PtyExit) {
      if (exited) return;
      exited = true;
      clearTimeout(timer);
      try {
        if (isDisposable(subscription)) subscription.dispose();
      } catch (error) {
        entry.error = error;
      }
      try {
        for (const listener of [...listeners]) listener(event);
      } finally {
        listeners.clear();
        if (child.closed && typeof child.closed.then === "function")
          Promise.resolve(child.closed).then(
            () => {
              children.delete(entry);
              complete();
            },
            (error: unknown) => {
              entry.error = error;
              children.delete(entry);
              complete();
            },
          );
        else {
          children.delete(entry);
          complete();
        }
      }
    }
    subscription = child.onExit((event) => finish(event));
    function terminate() {
      if (exited || terminating) return;
      terminating = true;
      timer = setTimeout(() => {
        try {
          if (!exited) child.kill("SIGKILL");
        } catch (error) {
          entry.error = error;
        } finally {
          finish({ exitCode: 137 });
        }
      }, 5000);
      try {
        child.kill("SIGTERM");
      } catch (error) {
        terminating = false;
        throw error;
      }
    }
    return new Proxy(child, {
      get(target, name): unknown {
        if (name === "kill") return terminate;
        if (name === "onExit")
          return (listener: (event: PtyExit) => void): Disposable => {
            listeners.add(listener);
            return { dispose: () => listeners.delete(listener) };
          };
        const value: unknown = Reflect.get(target, name, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }
  return {
    spawnPty:
      (spawn) =>
      (...args) =>
        own((spawn || loadPtySpawn())(...args)),
    spawnReply:
      (spawn) =>
      (...args) =>
        own(spawn(...args)),
    async stop() {
      const owned = [...children];
      for (const child of owned) {
        try {
          child.terminate();
        } catch (error) {
          child.error = error;
        }
      }
      await Promise.all(owned.map((child) => child.closed));
      const failures = owned.flatMap((child) =>
        child.error ? [child.error] : [],
      );
      if (failures.length)
        throw new AggregateError(failures, "Owned child shutdown failed");
    },
  };
}
