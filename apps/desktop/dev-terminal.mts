// Noscratch development mode for a checkout (`pnpm dev` at the repository root). It never uses the
// installed app, its stable profile or a LaunchAgent: the local service runs in the foreground from
// this checkout (`local-server serve`) and Electron runs from .dwarf/terminal/dev-build, both with
// the checkout profile .dwarf/terminal/profile (SLACK_TERMINAL_INSTALLED is never set).
//
// Offline: every child gets NOSCRATCH_OFFLINE=1 and never NOSCRATCH_POSTHOG_TOKEN, so error
// reporting (PostHog), the update feed and the store link are off and Electron's Chromium resolves
// no host but loopback. `pnpm dev:check-offline` proves it under a network-deny sandbox.
//
// - runtime and desktop main/preload/terminal `.cts` sources: tsc --watch emits in place; each
//   successful compile reassembles dev-build and restarts only this loop's Electron child.
// - renderer TSX/CSS: Vite dev server on 127.0.0.1 with React fast refresh (HMR).
// - extension sources: rebuilds .dwarf/terminal/extension; reload the unpacked extension in Chrome
//   yourself. While the loop runs, Chrome's one native messaging registration points at this
//   checkout's service (dev-native-host.mts), so that extension connects here, not to the installed
//   app; Ctrl-C gives the registration back. Do not run the installed app at the same time.
// The service is started once and keeps its sessions across Electron restarts. It runs detached
// (its output goes to <profile>/logs/dev-service.log): stopping the loop while it holds replies
// leaves it and its reply LLMs running, like the installed service outliving the app, and the next
// loop reuses it when the service sources are unchanged (dev-service.mts). Changed sources restart
// it, which ends its replies. With no replies, stopping the loop stops it. The app's
// 「サーバーを停止」 stops it for good.
//
// `--no-electron` runs the service, the compilers, Vite and the extension rebuild without Electron.
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import react from '@vitejs/plugin-react';
import { createServer, transformWithOxc, type Plugin, type ViteDevServer } from 'vite';
import { claimNativeHost, releaseNativeHost } from './dev-native-host.mts';
import { devServiceEnv, devToolMode, keepServiceOnExit, prepareDevServiceStart, readDevServiceRecord, removeDevServiceRecord, reusableService, serviceExitShutdownCode, serviceSourceHash, writeDevServiceRecord } from './dev-service.mts';
import { readProductVersion } from './product-metadata.mts';

const source = import.meta.dirname;
const root = path.resolve(source, '../..');
const extensionSource = path.join(root, 'apps/browser-extension/terminal');
const output = path.join(root, '.dwarf/terminal/dev-build');
const profile = path.join(root, '.dwarf/terminal/profile');
const serviceCli = path.join(root, 'apps/local-server/src/cli.cjs');
const withElectron = !process.argv.includes('--no-electron');
// `--no-mcp`: the reply and knowledge LLMs get no MCP server and no hooks (company accounts that forbid them).
const toolMode = devToolMode(process.argv);
const extensionOutput = path.join(root, '.dwarf/terminal/extension');
const hostDirectory = path.join(os.homedir(), 'Library/Application Support/Google/Chrome/NativeMessagingHosts');
// `pnpm dev:check-offline` only: Electron records Chromium's network log there and, because that
// check runs everything inside a network-deny `sandbox-exec` that Chromium's own sandbox cannot
// nest in, starts without Chromium's process sandbox.
const checkDirectory = process.env.NOSCRATCH_OFFLINE_PROBE_LOG ? process.argv.find((arg) => arg.startsWith('--check-offline='))?.slice('--check-offline='.length) : undefined;
let electronStarts = 0;
// The offline check runs in a sandbox and must leave Chrome's registration alone.
const connectsChrome = !checkDirectory;
let claimedChrome = false;
const electronArgs = (): string[] => (checkDirectory ? ['--no-sandbox', `--log-net-log=${path.join(checkDirectory, `netlog-${String(++electronStarts)}.json`)}`, '--net-log-capture-mode=Everything'] : []);
const require = createRequire(import.meta.url);
const compilers = [
  { name: 'runtime', tsc: path.join(root, 'packages/slack-terminal-runtime/node_modules/typescript/bin/tsc'), project: path.join(root, 'packages/slack-terminal-runtime/tsconfig.json') },
  { name: 'desktop', tsc: path.join(source, 'node_modules/typescript/bin/tsc'), project: path.join(source, 'tsconfig.node.json') },
] as const;
const mainFiles = ['main.cjs', 'preload.cjs'] as const;
const terminalFiles = ['desktop.cjs', 'startup.cjs', 'service-client.cjs', 'updater.cjs', 'bootstrap.cjs', 'native-updates.cjs', 'native-host.cjs', 'reveal.cjs', 'tray-activity.cjs', 'window-state.cjs', 'ORCA-LICENSE.txt'] as const;

const log = (message: string): void => void process.stdout.write(`[dev-terminal] ${message}\n`);
// The environment of every child: offline, and no PostHog token whatever the developer's shell has.
function offlineEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, NOSCRATCH_OFFLINE: '1' };
  delete env.NOSCRATCH_POSTHOG_TOKEN;
  return env;
}
const childEnv = offlineEnv(process.env);
const children = new Set<ChildProcess>();
const watchers: fs.FSWatcher[] = [];
let server: ViteDevServer | undefined;
let electron: ChildProcess | undefined;
let stopping = false;
let restartTimer: NodeJS.Timeout | undefined;
let extensionTimer: NodeJS.Timeout | undefined;
let extensionBuild: Promise<void> = Promise.resolve();
const compiled = new Map<string, boolean>();

// The renderer imports desktop and runtime helpers as `.cjs` (tsc's CommonJS output, which the
// production Vite build bundles). The dev server cannot serve CommonJS to the browser, so for any
// checkout `.cjs` with a `.cts` source beside it, it serves that source as an ES module instead.
const rendererCommonJsSources: Plugin = {
  name: 'noscratch-renderer-cts',
  enforce: 'pre',
  async resolveId(id, importer) {
    if (!importer || (!id.endsWith('.cjs') && !id.startsWith('@slack-terminal/'))) return null;
    const resolved = await this.resolve(id, importer, { skipSelf: true });
    const file = resolved?.id.split('?')[0];
    if (!file?.endsWith('.cjs')) return null;
    const real = fs.realpathSync(file);
    const cts = real.replace(/\.cjs$/, '.cts');
    return real.startsWith(root + path.sep) && !real.includes(`${path.sep}node_modules${path.sep}`) && fs.existsSync(cts) ? cts : null;
  },
  async transform(code, id) {
    if (!id.endsWith('.cts')) return null;
    const result = await transformWithOxc(code, id, { lang: 'ts' });
    return { code: result.code, map: result.map };
  },
};

function electronBinary(): string {
  const binary: unknown = require('electron');
  if (typeof binary !== 'string') throw new Error('Electron binary path unavailable');
  return binary;
}

async function stopChild(child: ChildProcess | undefined): Promise<void> {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  const force = setTimeout(() => child.kill('SIGKILL'), 5000);
  try {
    await exited;
  } finally {
    clearTimeout(force);
  }
}

// The loop is shutting down (the service stopped during startup, or Ctrl-C): start nothing more.
class LoopStopped extends Error {}
const stillRunning = (): void => {
  if (stopping) throw new LoopStopped();
};

function owned(command: string, args: readonly string[], options: { stdout?: (line: string) => void; env?: NodeJS.ProcessEnv } = {}): ChildProcess {
  if (stopping) throw new LoopStopped();
  const child = spawn(command, args, { cwd: root, env: options.env ?? childEnv, stdio: ['ignore', 'pipe', 'inherit'] });
  children.add(child);
  child.on('exit', () => children.delete(child));
  if (child.stdout) createInterface({ input: child.stdout }).on('line', (line) => (options.stdout ? options.stdout(line) : process.stdout.write(`${line}\n`)));
  return child;
}

async function run(command: string, args: readonly string[]): Promise<void> {
  const child = owned(command, args);
  const [code] = await once(child, 'exit');
  if (code !== 0) throw new Error(`${path.basename(args[0] ?? command)} exited with ${String(code)}`);
}

async function assemble(): Promise<void> {
  fs.mkdirSync(path.join(output, 'terminal'), { recursive: true, mode: 0o700 });
  for (const name of mainFiles) fs.copyFileSync(path.join(source, name), path.join(output, name));
  for (const name of terminalFiles) fs.copyFileSync(path.join(source, 'terminal', name), path.join(output, 'terminal', name));
  const product = await readProductVersion();
  fs.writeFileSync(path.join(output, 'release-config.json'), JSON.stringify({ version: 1, mode: 'development', appVersion: product.version, feedUrl: null, storeUrl: null }));
  const modules = path.join(output, 'node_modules');
  if (!fs.existsSync(modules)) fs.symlinkSync(path.join(source, 'node_modules'), modules, 'dir');
  else if (fs.realpathSync(modules) !== fs.realpathSync(path.join(source, 'node_modules'))) throw new Error('Foreign runtime modules');
}

function startElectron(origin: string): void {
  if (stopping) return;
  const child = spawn(electronBinary(), [path.join(output, 'main.cjs'), ...electronArgs()], {
    cwd: root,
    env: { ...childEnv, SLACK_TERMINAL_ROOT: root, NOSCRATCH_DEV_RENDERER_URL: `${origin}/`, SLACK_TERMINAL_INSTALLED: '' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  electron = child;
  children.add(child);
  child.on('exit', (code, signal) => {
    children.delete(child);
    if (electron === child && !stopping) log(`Electron exited (${signal ?? String(code)}); edit a source to restart or press Ctrl-C`);
  });
  if (child.stdout) createInterface({ input: child.stdout }).on('line', (line) => log(`electron: ${line}`));
  log(`Electron started (pid ${String(child.pid)}) with profile ${profile}`);
}

// Starts the checkout's service detached, or reuses the one an earlier loop left running, and
// resolves once it is ready. A service that stops after ready ends the loop.
let servicePid: number | undefined;
let serviceWatch: NodeJS.Timeout | undefined;
let keptService = false;
// The service answers (a reused one, or ours after ready): before that `cli stop` finds nothing to stop.
let serviceAnswers = false;
const serviceCliRun = async (command: 'status' | 'stop'): Promise<unknown> => {
  // Its own process group: a Ctrl-C in the loop's terminal must not cut a status or stop short.
  const child = spawn(process.execPath, [serviceCli, '--profile', profile, command], { cwd: root, env: childEnv, stdio: 'ignore', detached: true });
  const [code] = await once(child, 'exit');
  return code;
};
let serviceStarting: Promise<void> | undefined;
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
function watchService(pid: number): void {
  serviceWatch = setInterval(() => {
    if (alive(pid) || stopping) return;
    clearInterval(serviceWatch);
    log('service exited, for example after 「サーバーを停止」; run pnpm dev (or npx -y github:nowly-lab/noscratch) again');
    void shutdown(0);
  }, 2000);
}
// sourceHash is taken before the startup emits, so an edit made meanwhile is not recorded as run.
async function startService(sourceHash: string): Promise<void> {
  fs.mkdirSync(path.join(profile, 'logs'), { recursive: true, mode: 0o700 });
  const running = (await serviceCliRun('status')) === 0;
  // Stopped meanwhile: leave whatever runs (a kept service and its record) as it is.
  stillRunning();
  const record = readDevServiceRecord(profile);
  const descriptorPid: unknown = running ? require('@slack-terminal/runtime/descriptor').readDescriptor(profile)?.pid : undefined;
  const pid = typeof descriptorPid === 'number' ? descriptorPid : null;
  if (!checkDirectory && pid !== null && reusableService({ running, record, descriptorPid: pid, sourceHash, toolMode })) {
    servicePid = pid;
    serviceAnswers = true;
    watchService(pid);
    log(`reusing the service an earlier loop left running (pid ${String(pid)}); its replies carry on`);
    return;
  }
  // A service this loop did not start (a LaunchAgent from an older loop, or one left behind) may
  // not be offline, and one started from other sources runs other code: stop it, then run our own.
  if (running) {
    const ours = record !== null && pid !== null && record.pid === pid;
    log(!ours ? `stopping a service for ${profile} that this loop did not start (it may not be offline)` : checkDirectory ? 'stopping the service an earlier loop left running (the offline check starts its own; its replies end)' : 'the service sources or the MCP mode (--no-mcp) changed since the running service started: restarting it (replies resume only when the MCP mode is unchanged)');
    if ((await serviceCliRun('stop')) !== 0) throw new Error('could not stop the running service for the checkout profile');
  }
  stillRunning();
  removeDevServiceRecord(profile);
  // Starting is this loop's explicit start (dev-service.mts). Its LaunchAgent never relaunches by
  // itself (RunAtLoad and KeepAlive are false).
  prepareDevServiceStart(profile);
  const { version } = await readProductVersion();
  stillRunning();
  const logFile = path.join(profile, 'logs', 'dev-service.log');
  const out = fs.openSync(logFile, 'w', 0o600);
  // Detached: its own process group, so Ctrl-C in the loop's terminal does not reach it, and no
  // pipe to this loop, so it keeps writing after the loop is gone.
  const child = spawn(process.execPath, [serviceCli, '--profile', profile, 'serve'], {
    cwd: root,
    env: devServiceEnv(childEnv, version, path.join(output, 'main.cjs'), toolMode),
    stdio: ['ignore', out, out],
    detached: true,
  });
  fs.closeSync(out);
  child.unref();
  // Owned from here: a shutdown that comes before ready stops it (settleService).
  servicePid = child.pid;
  let ready = false;
  await new Promise<void>((resolve, reject) => {
    const poll = setInterval(() => {
      if (stopping) {
        clearInterval(poll);
        reject(new LoopStopped());
        return;
      }
      if (!fs.readFileSync(logFile, 'utf8').includes('"event":"ready"')) return;
      clearInterval(poll);
      ready = true;
      serviceAnswers = true;
      resolve();
    }, 200);
    child.once('exit', (code, signal) => {
      clearInterval(poll);
      reject(new Error(`service exited before ready (${signal ?? String(code)}); see ${logFile}`));
      const exitCode = serviceExitShutdownCode({ ready, stopping, code });
      if (exitCode === null) return;
      log(`service exited (${signal ?? String(code)}), for example after 「サーバーを停止」; run pnpm dev (or npx -y github:nowly-lab/noscratch) again`);
      void shutdown(exitCode);
    });
  });
  if (!child.pid) throw new Error('service started without a pid');
  stillRunning();
  writeDevServiceRecord(profile, { pid: child.pid, sourceHash, toolMode });
  log(`service ready (pid ${String(child.pid)}, loopback only; log ${logFile})${toolMode === 'files' ? '; no-MCP mode: reply LLMs get no MCP server and no hooks' : ''}`);
}

// The loop is stopping: leave the service running while it holds replies (keepServiceOnExit),
// otherwise stop it. An unanswered count stops it, as before.
async function settleService(): Promise<void> {
  clearInterval(serviceWatch);
  // A start under way settles first, so a half-started service is stopped, not left behind.
  await serviceStarting?.catch(() => {});
  const pid = servicePid;
  // This loop neither started nor reused a service: a kept one and its record are not ours to touch.
  if (pid === undefined) return;
  if (!alive(pid)) {
    removeDevServiceRecord(profile);
    return;
  }
  let sessions = 0;
  if (!checkDirectory) {
    const requester = require('@slack-terminal/runtime/management-client').createManagementRequester({ profile, timeoutMs: 5000 });
    try {
      const response: unknown = await requester.request({ op: 'list' });
      const value = typeof response === 'object' && response !== null && Reflect.get(response, 'ok') === true ? Reflect.get(response, 'value') : undefined;
      const list: unknown = typeof value === 'object' && value !== null ? Reflect.get(value, 'sessions') : undefined;
      sessions = Array.isArray(list) ? list.length : 0;
    } catch (error) {
      log(`could not list the service's replies (${error instanceof Error ? error.message : String(error)}); stopping it`);
    } finally {
      requester.close();
    }
  }
  if (keepServiceOnExit({ checkOffline: Boolean(checkDirectory), sessions })) {
    keptService = true;
    log(`left the service running (pid ${String(pid)}) for its ${String(sessions)} repl${sessions === 1 ? 'y' : 'ies'}; the next pnpm dev (or npx) shows them again. Chrome stays connected to it; stop it for good with the app's 「サーバーを停止」, then run pnpm dev once to give Chrome's registration back`);
    return;
  }
  // A service still starting has no descriptor yet, so `cli stop` reports success without stopping
  // it: signal our own child directly (before ready it has no SIGTERM handler, so it simply ends).
  const exited = async (): Promise<void> => {
    for (let waited = 0; alive(pid) && waited < 5000; waited += 100) await new Promise((resolve) => setTimeout(resolve, 100));
  };
  if (serviceAnswers) {
    await serviceCliRun('stop');
    await exited();
  }
  const signal = (name: NodeJS.Signals): void => {
    try {
      process.kill(pid, name);
    } catch {
      // Exited between the check and the signal.
    }
  };
  if (alive(pid)) signal('SIGTERM');
  await exited();
  if (alive(pid)) {
    log(`the service (pid ${String(pid)}) ignored SIGTERM for 5 s; killing it (its reply LLMs may be left running)`);
    signal('SIGKILL');
  }
  removeDevServiceRecord(profile);
}

// Chrome's registration now names this checkout's service; the allowed extension list is the
// runtime's (fixed IDs plus the unpacked Noscratch extensions Chrome has loaded).
function connectChrome(): void {
  if (!connectsChrome) return;
  if (!fs.existsSync(path.dirname(hostDirectory))) return log('Google Chrome is not set up on this Mac; the extension connection is skipped');
  if (fs.existsSync(path.join(profile, 'service-install.json'))) log(`${profile} holds install records from an older loop: the service uses them, not this checkout's browser bridge; delete the profile to use the checkout's`);
  const origins: unknown = require('@slack-terminal/runtime/extension-origins').allowedExtensionOrigins(os.homedir());
  if (!Array.isArray(origins) || !origins.every((origin) => typeof origin === 'string')) throw new Error('allowed extension origins unavailable');
  const claimed = claimNativeHost({ hostDirectory, profile, root, nodePath: process.execPath }, origins);
  claimedChrome = true;
  log(`Chrome extension connects to this checkout${claimed.previous ? ' (the previous registration comes back on Ctrl-C)' : ''}`);
  log(`load it once in chrome://extensions → Load unpacked: ${extensionOutput} (in the file dialog, ⌘⇧. shows hidden folders)`);
}

function disconnectChrome(): void {
  if (!claimedChrome) return;
  claimedChrome = false;
  try {
    const result = releaseNativeHost({ hostDirectory, profile });
    log(result === 'restored' ? 'Chrome registration given back to the installed app' : result === 'removed' ? 'Chrome registration removed' : 'Chrome registration is held by another app or checkout; left as it is');
  } catch (error) {
    log(`could not give back the Chrome registration: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function scheduleRestart(origin: string): void {
  if (stopping) return;
  clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    void (async () => {
      try {
        await assemble();
        if (!withElectron) return log('dev-build reassembled (--no-electron: Electron not restarted)');
        await stopChild(electron);
        if (!stopping) startElectron(origin);
      } catch (error) {
        log(`restart failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    })();
  }, 150);
}

function scheduleExtensionBuild(): void {
  clearTimeout(extensionTimer);
  extensionTimer = setTimeout(() => {
    extensionBuild = extensionBuild.then(async () => {
      if (stopping) return;
      try {
        await run(process.execPath, [path.join(source, 'build-terminal-extension.mts')]);
        log('extension rebuilt in .dwarf/terminal/extension; reload it in your development Chrome profile');
      } catch (error) {
        log(`extension build failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  }, 200);
}

async function shutdown(code: number): Promise<void> {
  if (stopping) return;
  stopping = true;
  clearTimeout(restartTimer);
  clearTimeout(extensionTimer);
  for (const watcher of watchers) watcher.close();
  await extensionBuild;
  // Electron first: a window that outlived the service would retry connecting to it.
  await stopChild(electron);
  await Promise.all([...children].map((child) => stopChild(child)));
  await settleService();
  // A service left running keeps Chrome's registration, so the extension still reaches its replies.
  if (!keptService) disconnectChrome();
  await server?.close();
  log(keptService ? 'stopped; only the service and its replies remain' : 'stopped; no owned child processes remain');
  process.exitCode = code;
}

process.on('SIGINT', () => void shutdown(0));
process.on('SIGTERM', () => void shutdown(0));
// Closing the terminal window or tab sends SIGHUP.
process.on('SIGHUP', () => void shutdown(0));
// Whatever ends the loop (an uncaught error included), Chrome must not stay on a dead launcher.
process.on('exit', () => { if (!keptService) disconnectChrome(); });

try {
  // Initial builds from source so a clean checkout works without prebuilt output.
  // The emit wrapper also removes stale emitted files whose source was renamed or deleted.
  const sourceHash = serviceSourceHash(root);
  for (const compiler of compilers) await run(process.execPath, [path.join(root, 'tooling/typescript/emit.mts'), compiler.project]);
  await run(process.execPath, [path.join(root, 'tooling/typescript/emit.mts'), path.join(root, 'apps/local-server/tsconfig.json')]);
  await run(process.execPath, [path.join(source, 'prepare-terminal.mts')]);
  await run(process.execPath, [path.join(source, 'build-terminal-extension.mts')]);
  serviceStarting = startService(sourceHash);
  await serviceStarting;
  stillRunning();
  connectChrome();
  await assemble();
  stillRunning();
  server = await createServer({
    configFile: false,
    root: source,
    publicDir: false,
    appType: 'custom',
    cacheDir: path.join(root, '.dwarf/terminal/vite-cache'),
    logLevel: 'warn',
    plugins: [rendererCommonJsSources, react()],
    server: { host: '127.0.0.1', port: 0, strictPort: false, fs: { strict: true, allow: [root] } },
    define: { 'process.env.NODE_ENV': JSON.stringify('development') },
  });
  const viteServer = server;
  viteServer.middlewares.use((request, response, next) => {
    if (request.url !== '/' && request.url !== '/index.html') return next();
    const html = '<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Noscratch (development)</title></head><body><div id="root"></div><script type="module" src="/terminal/entry.tsx"></script></body></html>';
    viteServer
      .transformIndexHtml('/', html)
      .then((transformed) => {
        response.setHeader('Content-Type', 'text/html; charset=utf-8');
        response.end(transformed);
      })
      .catch(next);
  });
  stillRunning();
  await viteServer.listen();
  stillRunning();
  const address = viteServer.httpServer?.address();
  if (!address || typeof address === 'string') throw new Error('Vite did not bind a loopback port');
  const origin = `http://127.0.0.1:${String(address.port)}`;
  log(`renderer HMR at ${origin}/`);
  for (const compiler of compilers) {
    owned(process.execPath, [compiler.tsc, '-p', compiler.project, '--watch', '--preserveWatchOutput'], {
      stdout: (line) => {
        const result = /Found (\d+) errors?\. Watching for file changes\./.exec(line);
        if (!result) {
          if (/error TS\d+/.test(line)) process.stdout.write(`${line}\n`);
          return;
        }
        const clean = result[1] === '0';
        const first = !compiled.has(compiler.name);
        compiled.set(compiler.name, clean);
        log(`${compiler.name} ${clean ? 'compiled' : `has ${String(result[1])} error(s); keeping the previous build`}`);
        if (clean && !first) scheduleRestart(origin);
      },
    });
  }
  const extensionPattern = /\.(?:ts|html|css|json)$/;
  watchers.push(fs.watch(extensionSource, (_event, name) => { if (name && extensionPattern.test(String(name)) && !String(name).endsWith('.d.ts')) scheduleExtensionBuild(); }));
  if (withElectron) startElectron(origin);
  else log('--no-electron: service, compilers, Vite and extension rebuild are running');
} catch (error) {
  if (error instanceof LoopStopped) {
    // shutdown() already ran; close a Vite server created after it.
    await server?.close();
  } else {
    log(error instanceof Error ? error.message : String(error));
    await shutdown(1);
  }
}
