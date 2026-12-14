import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url),
  root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const pty = path.dirname(require.resolve("node-pty/package.json"));
const real = await fs.realpath(pty);
if (!real.startsWith(root + path.sep))
  throw Error("Refusing to prepare dependencies outside this worktree");
if (process.platform === "darwin") {
  const helper = path.join(real, "prebuilds", `darwin-${process.arch}`, "spawn-helper"),
    temp = helper + ".private-" + process.pid;
  // Break potential pnpm hardlinks before changing mode; never modify another checkout's copy.
  await fs.writeFile(temp, await fs.readFile(helper), { flag: "wx", mode: 0o755 });
  await fs.rename(temp, helper);
}
console.log("Prepared worktree-owned PTY helper");

// Native PTYs are prepared for bundled Node only; Electron is a management client.
console.log("Shared artifact: pnpm --dir tooling/local-runtime build (host architecture only)");
