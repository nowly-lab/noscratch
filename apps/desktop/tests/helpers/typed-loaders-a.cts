// Typed boundaries for desktop tests that execute owned sources outside this TypeScript program:
// browser/renderer TypeScript transpiled on the fly, classic content-script globals, ESM tooling
// loaded with dynamic import() and untyped package internals. Everything crossing these
// boundaries is `unknown` until a zod schema or type guard below has checked the members used.
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { z } from 'zod';

/**
 * A function value. Only `typeof value === 'function'` is checked: a call signature cannot be
 * verified at run time, so the arguments and the result are deliberately `unknown`, and callers
 * validate any result they read with a schema or guard.
 */
export type Callable = (...args: unknown[]) => unknown;
/** A constructor value, checked like Callable; the constructed instance is `unknown` until validated. */
export type Constructor = new (...args: unknown[]) => unknown;

export function isCallable(value: unknown): value is Callable {
  return typeof value === 'function';
}

export function isConstructor(value: unknown): value is Constructor {
  return typeof value === 'function';
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** A zod schema for a callable member; validation only checks that the value is a function (see Callable). */
export const callable = z.custom<Callable>(isCallable, 'expected a function');

/**
 * Narrows `value` to the schema's type when it parses. The schema's input and output types must be
 * the same (no defaults, transforms or coercions), so a successful parse means the original,
 * uncopied value already has every member the schema lists; extra members are not claimed.
 */
function conforms<T>(schema: z.ZodType<T, T>, value: unknown): value is T {
  return schema.safeParse(value).success;
}

/** Validates `value` against `schema` and returns the same (uncopied) value, narrowed. */
export function shape<T>(schema: z.ZodType<T, T>, value: unknown): T {
  if (conforms(schema, value)) return value;
  const result = schema.safeParse(value);
  throw new TypeError(`unexpected shape: ${result.success ? 'unknown' : z.prettifyError(result.error)}`);
}

/** Narrows a returned value to a callable, failing when it is not a function. */
export function toCallable(value: unknown): Callable {
  if (!isCallable(value)) throw new TypeError('expected a function');
  return value;
}

/** Returns the named member of `value` as a callable, failing when it is not a function. */
export function member(value: unknown, name: string): Callable {
  if (!isRecord(value)) throw new TypeError(`expected an object with ${name}`);
  const found = value[name];
  if (!isCallable(found)) throw new TypeError(`${name} is not a function`);
  return found;
}

/** Reads a global defined by a script evaluated inside a window or VM context. */
export function globalValue(target: object, name: string): unknown {
  const value: unknown = Reflect.get(target, name);
  return value;
}

/** Loads a CommonJS module whose package ships no usable types; the result is unchecked. */
export function requireUntyped(id: string, from: string = __filename): unknown {
  const value: unknown = createRequire(from)(id);
  return value;
}

/** Resolves a package entry the way `require.resolve` does from `from`. */
export function resolveFrom(id: string, from: string = __filename): string {
  return createRequire(from).resolve(id);
}

/** Dynamically imports a module (for example ESM tooling `.mts` executed by Node type stripping). */
export async function importFile(file: string): Promise<unknown> {
  const specifier: string = pathToFileURL(file).href;
  const loaded: unknown = await import(specifier);
  return loaded;
}

/** Transpiles an owned TypeScript source to CommonJS exactly as the previous inline loaders did. */
export function transpile(file: string, compilerOptions: ts.CompilerOptions = {}): string {
  return ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, ...compilerOptions } }).outputText;
}

export type RequireOverride = (id: string, fallback: (id: string) => unknown) => unknown;

/**
 * Compiles `file` in this realm as a CommonJS module (the behavior of `Module#_compile`), with an
 * optional `require` override. Returns the module's unchecked exports.
 */
export function loadModule(file: string, compilerOptions: ts.CompilerOptions = {}, override?: RequireOverride): Record<string, unknown> {
  const nodeRequire = createRequire(file);
  const fallback = (id: string): unknown => {
    // Browser sources import sibling TypeScript as './name.js'; transpile the sibling the same way.
    if (id.startsWith('.') && id.endsWith('.js')) {
      const sibling = path.resolve(path.dirname(file), id.slice(0, -3) + '.ts');
      if (fs.existsSync(sibling) && !fs.existsSync(path.resolve(path.dirname(file), id))) return loadModule(sibling, compilerOptions);
    }
    const value: unknown = nodeRequire(id);
    return value;
  };
  const moduleRequire = override ? (id: string): unknown => override(id, fallback) : fallback;
  const exports: Record<string, unknown> = {};
  const record = { exports };
  const body = vm.compileFunction(transpile(file, compilerOptions), ['exports', 'require', 'module', '__filename', '__dirname'], { filename: file });
  Reflect.apply(body, exports, [exports, moduleRequire, record, file, path.dirname(file)]);
  return record.exports;
}

/** Runs a transpiled source in a fresh VM context whose `exports` object is returned. */
export function runInNewContext(file: string, context: Record<string, unknown>, options: { compilerOptions?: ts.CompilerOptions; filename?: string } = {}): Record<string, unknown> {
  const exports: Record<string, unknown> = {};
  vm.runInNewContext(transpile(file, options.compilerOptions), { ...context, exports }, options.filename ? { filename: options.filename } : undefined);
  return exports;
}

/** Narrows `value` to an instance of `type` (for example a happy-dom window's element classes). */
export function instance<T>(value: unknown, type: abstract new (...args: never[]) => T): T {
  if (value instanceof type) return value;
  throw new TypeError(`expected an instance of ${type.name}`);
}

/** An EventEmitter standing in for electron-updater's MacUpdater, as the updater tests drive it. */
export class FakeUpdaterBackend extends EventEmitter {
  autoDownload = true;
  autoInstallOnAppQuit = true;
  allowDowngrade = true;
  allowPrerelease = true;
  checkForUpdates: () => Promise<unknown> = async () => {};
  downloadUpdate: () => Promise<unknown> = async () => {};
  quitAndInstall: (isSilent: boolean, isForceRunAfter: boolean) => unknown = () => {};
}

/** A NodeJS.Timeout handle for injected fake clocks; it schedules nothing by itself. */
export class FakeTimer implements NodeJS.Timeout {
  constructor(readonly id: number) {}
  close(): this { return this; }
  hasRef(): boolean { return false; }
  ref(): this { return this; }
  refresh(): this { return this; }
  unref(): this { return this; }
  [Symbol.toPrimitive](): number { return this.id; }
  [Symbol.dispose](): void {}
  _onTimeout(): void {}
}
