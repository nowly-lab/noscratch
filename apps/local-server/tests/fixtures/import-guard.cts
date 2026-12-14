// Child process: importing the server and CLI must not write settings, spawn,
// or load Electron/node-pty. argv: <main.cjs> <cli.cjs>
import fs from "node:fs";
import child from "node:child_process";
import Module from "node:module";
const [main, cli] = process.argv.slice(2);
if (main === undefined || cli === undefined) throw Error("module arguments required");
type Loader = (this: unknown, name: string, ...args: unknown[]) => unknown;
const isLoader = (value: unknown): value is Loader => typeof value === "function";
const load: unknown = Reflect.get(Module, "_load");
if (!isLoader(load)) throw Error("Module loader unavailable");
for (const method of ["mkdirSync", "writeFileSync", "renameSync"])
  Reflect.set(fs, method, () => {
    throw Error("Import wrote settings");
  });
Reflect.set(child, "spawn", () => {
  throw Error("Import spawned");
});
const guarded: Loader = function (name, ...args) {
  if (name === "electron" || name === "node-pty") throw Error("Unexpected host import");
  return load.call(this, name, ...args);
};
Reflect.set(Module, "_load", guarded);
require(main);
require(cli);
