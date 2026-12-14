// Installed as <profile>/bin/native-host.cjs (emitted by tsc, copied verbatim by
// install.mjs). The profile is this file's parent directory; the active release
// is named by runtime-active.json, so no per-install values are embedded.
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Readable, Writable } from 'node:stream';
type NativeHostModule = {
  serve(input: Readable, output: Writable, origin: string | undefined, handle: unknown): boolean;
  createNativeHost(options: { profile: string; observabilityConfig: string }): unknown;
};
function isNativeHostModule(value: unknown): value is NativeHostModule {
  return (
    typeof value === 'object' &&
    value !== null &&
    'serve' in value &&
    typeof value.serve === 'function' &&
    'createNativeHost' in value &&
    typeof value.createNativeHost === 'function'
  );
}
function activeArtifactId(raw: string): string {
  const active: unknown = JSON.parse(raw);
  const artifactId: unknown = typeof active === 'object' && active !== null ? Reflect.get(active, 'artifactId') : undefined;
  if (typeof artifactId !== 'string') throw Error('INVALID_ACTIVE_RUNTIME');
  return artifactId;
}
const profile = path.resolve(__dirname, '..');
if (fs.existsSync(path.join(profile, 'runtime-installing.json'))) throw Error('INSTALLATION_IN_PROGRESS');
const root = path.join(profile, 'runtime/versions', activeArtifactId(fs.readFileSync(path.join(profile, 'runtime-active.json'), 'utf8')));
const host: unknown = require(path.join(root, 'node_modules/@slack-terminal/runtime/src/native-host.cjs'));
if (!isNativeHostModule(host)) throw Error('INVALID_RUNTIME_NATIVE_HOST');
if (!host.serve(process.stdin, process.stdout, process.argv[2], host.createNativeHost({ profile, observabilityConfig: path.join(root, 'observability.json') })))
  process.exitCode = 1;
