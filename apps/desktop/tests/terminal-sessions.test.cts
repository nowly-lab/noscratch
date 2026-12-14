import { test } from "node:test";
import assert from "node:assert/strict";
import * as pty from "node-pty";
import { Terminal } from "@xterm/headless";
import { z } from "zod";
import { createSessionManager, type SessionManagerOptions } from "@slack-terminal/runtime/sessions";
import { onUserData } from "@slack-terminal/runtime/user-input";
import { createOutputFramer } from "@slack-terminal/runtime/output-framer";
import type { Pty, PtyExit, Response } from "@slack-terminal/runtime/types";
import { shape } from "./helpers/typed-loaders-a.cjs";
type FakePty = Pty & { input?: string; size?: [number, number]; emit(s: string): void };
// Responses are read without first checking `ok`, as before; these helpers narrow what is read.
const Created = z.object({ id: z.string(), generation: z.string() });
const Snapshot = z.object({ mode: z.unknown().optional(), ansi: z.string(), sequence: z.number() });
function valueOf(response: Response): unknown {
  return response.ok ? response.value : undefined;
}
function codeOf(response: Response): string | undefined {
  return response.ok ? undefined : response.code;
}
function fixture(options: Partial<SessionManagerOptions> = {}) {
  const processes: FakePty[] = [];
  const m = createSessionManager({
    cwd: process.cwd(),
    shell: "/bin/zsh",
    ...options,
    spawn: () => {
      let data: ((data: string) => void) | undefined, exit: ((event: PtyExit) => void) | undefined;
      const p: FakePty = {
        write(v) {
          p.input = (p.input || "") + v;
        },
        resize(c, r) {
          p.size = [c, r];
        },
        kill() {
          exit?.({ exitCode: 0 });
        },
        onData(f) {
          data = f;
          return { dispose() {} };
        },
        onExit(f) {
          exit = f;
          return { dispose() {} };
        },
        emit(s) {
          data?.(s);
        },
      };
      processes.push(p);
      return p;
    },
  });
  const command = (client: string, op: string, extra: Record<string, unknown> = {}) => m.request(client, { op, appId: m.appId, ...extra });
  return { m, command, processes };
}
test("create receipt is idempotent; conflicting and stale requests have no effects", async () => {
  const f = fixture();
  const req = { requestId: "req-1", cwd: process.cwd(), title: "Test" };
  const a = await f.command("local", "create", req);
  assert.equal(a.ok, true);
  assert.deepEqual(await f.command("local", "create", req), a);
  assert.equal(f.processes.length, 1);
  assert.equal((await f.command("local", "create", { ...req, title: "different" })).ok, false);
  assert.equal((await f.command("local", "create", { ...req, appId: "old" })).ok, false);
  await f.m.shutdown();
});
test("first input atomically takes control, viewing does not; stale resize is rejected", async () => {
  const f = fixture();
  const a = shape(Created, valueOf(await f.command("a", "create", { requestId: "r", cwd: process.cwd(), title: "A" })));
  const target = { sessionId: a.id, generation: a.generation };
  await f.command("b", "attach", target);
  assert.equal(f.m.list()[0].controller, null);
  assert.equal((await f.command("a", "input", { ...target, data: "first" })).ok, true);
  assert.equal(f.m.list()[0].controller, "a");
  await f.command("b", "attach", target);
  assert.equal(f.m.list()[0].controller, "a");
  assert.equal((await f.command("b", "input", { ...target, data: "second" })).ok, true);
  assert.equal(f.processes[0].input, "firstsecond");
  assert.equal((await f.command("a", "resize", { ...target, cols: 90, rows: 20 })).ok, false);
  const pending = f.command("b", "input", { ...target, data: "never" });
  f.m.disconnect("b");
  assert.equal((await pending).ok, false);
  assert.equal(f.processes[0].input, "firstsecond");
  assert.equal(f.m.list()[0].state, "running");
  assert.equal((await f.command("new-connection", "input", { ...target, data: "third" })).ok, true);
  assert.equal(f.processes[0].input, "firstsecondthird");
  await f.m.shutdown();
});
test("stop acts on selected session without a separate control step", async () => {
  const f = fixture();
  const a = shape(Created, valueOf(await f.command("a", "create", { requestId: "a", cwd: process.cwd(), title: "A" })));
  await f.command("a", "create", { requestId: "b", cwd: process.cwd(), title: "B" });
  assert.equal(
    (await f.command("b", "stop", { sessionId: a.id, generation: a.generation, requestId: "stop" }))
      .ok,
    true,
  );
  assert.deepEqual(
    f.m.list().map((s) => s.state),
    ["running"],
  );
  await f.m.shutdown();
});
test("snapshot after replay truncation is retained until explicit stop removes the session", async () => {
  const f = fixture({ replayLimit: 16 });
  const a = shape(Created, valueOf(await f.command("a", "create", { requestId: "r", cwd: process.cwd(), title: "A" })));
  const target = { sessionId: a.id, generation: a.generation };
  f.processes[0].emit("hello terminal\r\n");
  f.processes[0].emit("more output\r\n");
  const v = shape(Snapshot, valueOf(await f.command("b", "attach", { ...target, since: 0 })));
  assert.equal(v.mode, "snapshot");
  assert.match(v.ansi, /hello terminal/);
  await f.command("a", "control", target);
  await f.command("a", "stop", { ...target, requestId: "stop" });
  assert.equal(codeOf(await f.command("b", "attach", target)), "NOT_FOUND");
  assert.equal(f.processes.length, 1);
  await f.m.shutdown();
});
test("disconnect invalidates queued control and lifecycle requests", async () => {
  const f = fixture();
  const a = shape(Created, valueOf(await f.command("a", "create", { requestId: "r", cwd: process.cwd(), title: "A" })));
  const pending = f.command("a", "control", { sessionId: a.id, generation: a.generation });
  f.m.disconnect("a");
  assert.equal((await pending).ok, false);
  assert.equal(f.m.list()[0].controller, null);
  await f.m.shutdown();
});
test("split CSI escape is retained until complete across snapshot", async () => {
  const f = fixture();
  const a = shape(Created, valueOf(await f.command("a", "create", { requestId: "r", cwd: process.cwd(), title: "A" })));
  const target = { sessionId: a.id, generation: a.generation };
  f.processes[0].emit("\x1b[31");
  const first = shape(Snapshot, valueOf(await f.command("b", "attach", target)));
  f.processes[0].emit("mRED");
  const next = shape(Snapshot, valueOf(await f.command("b", "attach", { ...target, since: first.sequence })));
  assert.match(next.ansi, /\x1b\[31mRED/);
  await f.m.shutdown();
});
test("failed create receipt stays immutable on retry", async () => {
  const f = fixture();
  const c = { requestId: "bad", cwd: "/path/that/does/not/exist", title: "A" };
  assert.equal(codeOf(await f.command("a", "create", c)), "DIRECTORY");
  assert.equal(
    codeOf(await f.command("a", "create", { ...c, cwd: process.cwd() })),
    "REQUEST_CONFLICT",
  );
  await f.m.shutdown();
});
test("receipt identity survives connection changes without duplicate processes", async () => {
  const f = fixture();
  const c = {
    op: "create",
    appId: f.m.appId,
    requestId: "same",
    cwd: process.cwd(),
    title: "Reconnect",
  };
  const a = await f.m.request("socket-1", c, "device");
  f.m.disconnect("socket-1");
  assert.deepEqual(await f.m.request("socket-2", c, "device"), a);
  assert.equal(f.processes.length, 1);
  await f.m.shutdown();
});
test("real PTY responds and exits using configured shell", async () => {
  const m = createSessionManager({
    cwd: process.cwd(),
    shell: "/bin/zsh",
    spawn: (shell, _args, options) =>
      pty.spawn(shell, ["-f"], {
        ...options,
        env: { PATH: "/usr/bin:/bin", TERM: "xterm-256color" },
      }),
  });
  try {
    const result = await m.request("test", {
      op: "create",
      appId: m.appId,
      requestId: "real",
      cwd: process.cwd(),
      title: "Real PTY",
    });
    assert.equal(result.ok, true);
    const created = shape(Created, valueOf(result));
    const target = {
      appId: m.appId,
      sessionId: created.id,
      generation: created.generation,
    };
    await m.request("test", { op: "control", ...target });
    let resolveOutput = () => {};
    const output = new Promise<void>((resolve) => {
      resolveOutput = resolve;
    });
    let collected = "";
    const off = m.subscribe((e) => {
      if (e.type === "output") {
        collected += e.data;
        if (collected.includes("PTY_RESULT_42")) resolveOutput();
      }
    });
    await m.request("test", { op: "input", ...target, data: "printf 'PTY_%s\\n' RESULT_42\r" });
    await Promise.race([
      output,
      new Promise((_, reject) => {
        const t = setTimeout(() => reject(Error("PTY output timeout")), 3000);
        t.unref();
      }),
    ]);
    off();
    assert.match(
      shape(Snapshot, valueOf(await m.request("test", { op: "attach", ...target }))).ansi,
      /PTY_RESULT_42/,
    );
    await m.request("test", { op: "stop", ...target, requestId: "stop-real" });
  } finally {
    await m.shutdown();
  }
});

test("headless owner replies once without assigning a viewer control", async () => {
  const f = fixture();
  const a = shape(Created, valueOf(await f.command("a", "create", { requestId: "r", cwd: process.cwd(), title: "A" })));
  f.processes[0].emit("\x1b[6n");
  await f.command("b", "attach", { sessionId: a.id, generation: a.generation });
  assert.equal(f.processes[0].input, "\x1b[1;1R");
  assert.equal(f.m.list()[0].controller, null);
  await f.m.shutdown();
});
test("pinned xterm adapter sends user input but suppresses protocol replies", async () => {
  const terminal = new Terminal();
  const values: string[] = [];
  const subscription = onUserData(terminal, (value) => values.push(value));
  await new Promise<void>((resolve) => terminal.write("\x1b[6n", resolve));
  assert.deepEqual(values, []);
  terminal.input("first", true);
  terminal.input("日本語", true);
  assert.deepEqual(values, ["first", "日本語"]);
  subscription.dispose();
  terminal.dispose();
});
test("ESC restart inside incomplete CSI remains buffered for snapshot continuity", () => {
  const frame = createOutputFramer();
  assert.equal(frame("\x1b[31\x1b["), "");
  assert.equal(frame("0mRED"), "\x1b[31\x1b[0mRED");
});

test("authoritative terminal answers foreground, background and palette queries once", async () => {
  const f = fixture();
  const a = shape(Created, valueOf(await f.command("a", "create", { requestId: "r", cwd: process.cwd(), title: "A" })));
  f.processes[0].emit("\x1b]10;?\x07\x1b]11;?\x07\x1b]4;1;?\x07");
  await f.command("b", "attach", { sessionId: a.id, generation: a.generation });
  assert.equal(
    f.processes[0].input,
    "\x1b]10;rgb:e0e0/e5e5/eded\x1b\\\x1b]11;rgb:1010/1313/1919\x1b\\\x1b]4;1;rgb:cccc/0000/0000\x1b\\",
  );
  assert.equal(f.m.list()[0].controller, null);
  await f.m.shutdown();
});
