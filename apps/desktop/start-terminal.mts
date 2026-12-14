import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readProductBrandSync } from "./product-metadata.mts";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const brand=readProductBrandSync();
const child = spawn(
  path.join(root, ".dwarf/terminal",brand.bundleName,"Contents/MacOS",brand.name),
  [],
  { stdio: "inherit", env: { ...process.env, SLACK_TERMINAL_ROOT: root } },
);
child.on("exit", (code) => process.exit(code ?? 1));
