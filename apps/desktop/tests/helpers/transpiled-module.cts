// Loads an owned TypeScript browser/renderer source as CommonJS for a Node test, exactly as the
// browser bundle would see it after type erasure. The returned exports are unchecked data; every
// caller validates the members it uses with a type guard before calling them.
import * as fs from "node:fs";
import * as path from "node:path";
import * as vm from "node:vm";
import { createRequire } from "node:module";
import ts from "typescript";

export type RequireOverride = (specifier: string, fallback: (specifier: string) => unknown) => unknown;

export function loadTranspiled(file: string, compilerOptions: ts.CompilerOptions, override?: RequireOverride): unknown {
  const output = ts.transpileModule(fs.readFileSync(file, "utf8"), { compilerOptions }).outputText;
  const nodeRequire = createRequire(file);
  const load = (specifier: string): unknown => {
    // Browser sources import sibling TypeScript as './name.js'; transpile the sibling the same way.
    if (specifier.startsWith(".") && specifier.endsWith(".js")) {
      const sibling = path.resolve(path.dirname(file), specifier.slice(0, -3) + ".ts");
      if (fs.existsSync(sibling) && !fs.existsSync(path.resolve(path.dirname(file), specifier))) return loadTranspiled(sibling, compilerOptions);
    }
    return nodeRequire(specifier);
  };
  const moduleRequire = override ? (specifier: string): unknown => override(specifier, load) : load;
  const record: { exports: unknown } = { exports: {} };
  const body = vm.compileFunction(output, ["exports", "require", "module", "__filename", "__dirname"], { filename: file });
  Reflect.apply(body, undefined, [record.exports, moduleRequire, record, file, path.dirname(file)]);
  return record.exports;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
