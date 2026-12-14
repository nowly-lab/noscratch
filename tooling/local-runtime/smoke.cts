// Emitted as <artifact>/smoke.cjs and run by the bundled Node with an empty PATH.
// Every module below resolves inside the relocated artifact, so each is loaded at
// run time and its shape checked here.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
require('./desktop/terminal/native-updates.cjs'); // Relocated desktop dependency closure, not just headless runtime.
type ProbePty = { kill(): void; onData(listener: (text: string) => void): unknown; onExit(listener: () => void): unknown };
type PtyModule = { spawn(file: string, args: string[], options: { cwd: string; env: Record<string, string> }): ProbePty };
type ToolCatalog = { tools: { name: string }[] };
type Supervisor = { connect(): Promise<{ client: { listTools(): Promise<unknown> } }> };
type BrowserSupervisorModule = { createBrowserSupervisor(options: { profile: string; nodePath: string; entrypoint: string }): Supervisor };
type Service = { stop(): Promise<void> };
type ServerModule = {
  serve(options: { profile: string; staticRoot: string; defaultCwd: string; providerFactory: () => Supervisor }): Promise<Service>;
};
const hasFunction = (value: unknown, name: string): boolean =>
  typeof value === 'object' && value !== null && typeof Reflect.get(value, name) === 'function';
const isPtyModule = (value: unknown): value is PtyModule => hasFunction(value, 'spawn');
const isBrowserSupervisorModule = (value: unknown): value is BrowserSupervisorModule => hasFunction(value, 'createBrowserSupervisor');
const isServerModule = (value: unknown): value is ServerModule => hasFunction(value, 'serve');
function isToolCatalog(value: unknown): value is ToolCatalog {
  const tools: unknown = typeof value === 'object' && value !== null ? Reflect.get(value, 'tools') : undefined;
  return Array.isArray(tools) && tools.every(tool => typeof tool === 'object' && tool !== null && typeof Reflect.get(tool, 'name') === 'string');
}
function load<T>(loaded: unknown, guard: (value: unknown) => value is T, name: string): T {
  if (!guard(loaded)) throw Error('Unsupported packaged module: ' + name);
  return loaded;
}
const runtimeRequire = createRequire(require.resolve('@slack-terminal/runtime/package.json'));
const { serve } = load(require('./cli/src/main.cjs'), isServerModule, 'cli/src/main.cjs');
const { createBrowserSupervisor } = load(
  require('@slack-terminal/runtime/browser-supervisor'),
  isBrowserSupervisorModule,
  '@slack-terminal/runtime/browser-supervisor',
);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-runtime-probe-'));
(async () => {
  let service: Service | undefined;
  try {
    const pty = load(runtimeRequire('node-pty'), isPtyModule, 'node-pty');
    await new Promise<void>((resolve, reject) => {
      let output = '';
      const child = pty.spawn('/bin/sh', ['-c', 'printf ready'], { cwd: profile, env: { PATH: '' } });
      const timer = setTimeout(() => {
        child.kill();
        reject(Error('PTY timeout'));
      }, 5000);
      child.onData(text => (output += text));
      child.onExit(() => {
        clearTimeout(timer);
        output === 'ready' ? resolve() : reject(Error('PTY failed'));
      });
    });
    const supervisor = createBrowserSupervisor({
      profile,
      nodePath: process.execPath,
      entrypoint: require.resolve('@slack-terminal/runtime/browser-bridge'),
    });
    service = await serve({
      profile,
      staticRoot: path.join(__dirname, 'cli/static'),
      defaultCwd: profile,
      providerFactory: () => supervisor,
    });
    const { client } = await supervisor.connect();
    const catalog = await client.listTools();
    if (!isToolCatalog(catalog) || !catalog.tools.some(tool => tool.name === 'slack__read_thread')) throw Error('Missing packaged provider');
    console.log(
      JSON.stringify({
        pty: 'ready',
        browserBridge: 'ready',
        server: 'ready',
        nodeABI: process.versions.modules,
        arch: process.arch,
      }),
    );
  } finally {
    await service?.stop();
    fs.rmSync(profile, { recursive: true, force: true });
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
