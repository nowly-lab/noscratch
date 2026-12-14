import type { Pty } from "@slack-terminal/runtime/types";
// A PTY that never starts a process; the runtime only needs its shape.
export const fakePty = (): Pty => ({
  write() {},
  resize() {},
  onData() {},
  onExit() {},
  kill() {},
});
