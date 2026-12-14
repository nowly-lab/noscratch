// Fixture native host started by the isolated browser through its shell launcher.
// argv: <runtime native-host.cjs> <profile> <control start URL> <origin>
import { createRequire } from 'node:module';
import type { Readable, Writable } from 'node:stream';
type NativeHostModule = {
  serve(input: Readable, output: Writable, origin: string | undefined, handle: unknown): boolean;
  createNativeHost(options: { profile: string; ensureService: () => Promise<unknown> }): unknown;
};
const isNativeHostModule = (value: unknown): value is NativeHostModule =>
  typeof value === 'object' && value !== null && typeof Reflect.get(value, 'serve') === 'function' && typeof Reflect.get(value, 'createNativeHost') === 'function';
const [hostModule, profile, startUrl, origin] = process.argv.slice(2);
if (hostModule === undefined || profile === undefined || startUrl === undefined) throw Error('native host fixture arguments required');
const loaded: unknown = createRequire(import.meta.url)(hostModule);
if (!isNativeHostModule(loaded)) throw Error('Unsupported runtime native host');
const handle = loaded.createNativeHost({
  profile,
  ensureService: async () => {
    const response = await fetch(startUrl);
    if (!response.ok) throw Error('Fixture bootstrap unavailable');
    const value: unknown = await response.json();
    return value;
  },
});
loaded.serve(process.stdin, process.stdout, origin, handle);
