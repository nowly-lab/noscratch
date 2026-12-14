import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import * as codexConfig from "../src/codex-config.cjs";
import { spawnCodexProcess } from "../src/codex-process.cjs";
test("Codex backend that ignores graceful shutdown receives force only through its owned child handle after 5 seconds", async (t) => {
  const signals: string[] = [],
    backend: EventEmitter & { pid: number; kill(signal: string): boolean } = Object.assign(new EventEmitter(), {
      pid: 123456,
      kill: (signal: string) => {
        signals.push(signal);
        if (signal === "SIGKILL") backend.emit("exit", 137);
        return true;
      },
    });
  // The compiled module reads its imports at call time, so the owned child, Codex
  // config and private directory are replaced on the real module objects.
  t.mock.method(codexConfig, "createCodexMcpConfig", () => ({ args: [], env: {} }));
  t.mock.method(codexConfig, "assertCodexMcpIsolation", () => {});
  t.mock.method(childProcess, "spawn", () => backend);
  t.mock.method(childProcess, "execFile", () => {
    throw Error("Unexpected queue");
  });
  const mkdtempSync = fs.mkdtempSync.bind(fs);
  let directory = "";
  t.mock.method(fs, "mkdtempSync", (prefix: string) => {
    directory = mkdtempSync(prefix);
    return directory;
  });
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const process = spawnCodexProcess(
    "fixture",
    { cwd: __dirname, env: {}, cols: 80, rows: 24, name: "xterm" },
    () => {
      throw Error("No PTY expected");
    },
  );
  process.kill();
  assert.deepEqual(signals, ["SIGTERM"]);
  t.mock.timers.tick(4999);
  await Promise.resolve();
  assert.deepEqual(signals, ["SIGTERM"]);
  t.mock.timers.tick(1);
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
});
