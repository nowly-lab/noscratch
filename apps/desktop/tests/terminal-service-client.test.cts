import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import ts from 'typescript';
import {
  makeRuntime,
  type FixtureRuntime,
  type MakeRuntimeOptions,
} from '../../../packages/slack-terminal-runtime/tests/fixtures/runtime.cjs';
import { managementCredential } from '@slack-terminal/runtime/settings';
import { ensureService, stopService } from '@slack-terminal/runtime/service-owner';
import { writeDescriptor, type ServiceDescriptor } from '@slack-terminal/runtime/descriptor';
import type { BoundTarget, Session, Snapshot } from '@slack-terminal/runtime/types';
import {
  attachOnlyService,
  createServiceClient,
  type ServiceEvent,
  type ServiceResponse,
  type ServiceState,
} from '../terminal/service-client.cjs';
import { loadTranspiled, isRecord } from './helpers/transpiled-module.cjs';
import { replaceGlobal } from './helpers/globals.cjs';

type ClientResponse = ServiceResponse | { ok: false; code: string; message: string };
type ClientFailure = Extract<ClientResponse, { ok: false }>;

// Response narrowing for reading values out of runtime responses; the tests' own assertions stay as written.
function okValue(response: ClientResponse) {
  if (!response.ok) throw Error(`Expected a successful response, got ${response.code}`);
  return response.value;
}
function sessionValue(response: ClientResponse): Session {
  const value = okValue(response);
  if (value === null || !('id' in value) || !('generation' in value)) throw Error('Expected a session response');
  return value;
}
function listValue(response: ClientResponse): { appId: string; sessions: Session[] } {
  const value = okValue(response);
  if (value === null || !('sessions' in value)) throw Error('Expected a session list response');
  return value;
}
function snapshotValue(response: ClientResponse): Snapshot {
  const value = okValue(response);
  if (value === null || !('ansi' in value)) throw Error('Expected a snapshot response');
  return value;
}
function failureOf(response: ClientResponse): ClientFailure {
  if (response.ok) throw Error('Expected a failed response');
  return response;
}

async function harness(t: TestContext, options: MakeRuntimeOptions = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-client-'));
  const token = managementCredential({ profile, create: true });
  if (token === null) throw Error('Management credential was not created');
  let runtime: FixtureRuntime | undefined,
    descriptor: ServiceDescriptor | undefined,
    stopCalls = 0,
    launchCalls = 0;
  const currentRuntime = (): FixtureRuntime => {
    if (!runtime) throw Error('Runtime is not started');
    return runtime;
  };
  const currentDescriptor = (): ServiceDescriptor => {
    if (!descriptor) throw Error('Runtime descriptor is not published');
    return descriptor;
  };
  async function start(): Promise<FixtureRuntime> {
    if (token === null) throw Error('Management credential was not created');
    runtime = await makeRuntime({
      ...options,
      profile,
      headless: true,
      management: {
        token,
        status: () => descriptor,
        stop: async () => {
          await currentRuntime().stop();
          fs.unlinkSync(path.join(profile, 'service.json'));
        },
      },
    });
    descriptor = await runtime.start();
    writeDescriptor(profile, descriptor);
    return runtime;
  }
  await start();
  const client = createServiceClient({
    profile,
    reconnectMs: 10,
    ensureService: options =>
      ensureService({
        ...options,
        launchAgent: {
          start() {
            launchCalls++;
            throw Error('must reuse');
          },
          remove() {
            throw Error('must reuse');
          },
        },
      }),
    stopService: async () => {
      stopCalls++;
      await stopService({ profile });
    },
  });
  t.after(async () => {
    client.disconnect();
    await currentRuntime().cleanup();
  });
  return {
    client,
    profile,
    get runtime() {
      return currentRuntime();
    },
    get descriptor() {
      return currentDescriptor();
    },
    get stopCalls() {
      return stopCalls;
    },
    get launchCalls() {
      return launchCalls;
    },
    async restart() {
      await currentRuntime().stop();
      await start();
    },
  };
}
const waitFor = async (predicate: () => boolean): Promise<void> => {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) throw Error('Timed out');
    await new Promise(r => setTimeout(r, 10));
  }
};
test('desktop reuses CLI service; hide/quit disconnect preserve children; explicit stop alone stops service', async t => {
  const h = await harness(t),
    identity = await h.client.initialize();
  assert.equal(identity.appId, h.descriptor.instanceId);
  assert.deepEqual(Object.keys(identity).sort(), ['appId', 'clientId', 'cwd']);
  const events: ServiceEvent[] = [];
  h.client.subscribe(e => events.push(e));
  const created = await h.client.request({
    op: 'create',
    appId: identity.appId,
    requestId: 'create',
    cwd: h.profile,
    title: 'CLI shared',
  });
  assert.equal(created.ok, true);
  await waitFor(() => events.some(e => e.type === 'session'));
  h.client.disconnect();
  assert.equal(h.stopCalls, 0);
  assert.equal(h.runtime.liveOwnedChildren(), 1);
  const again = await h.client.initialize();
  assert.notEqual(again.clientId, identity.clientId);
  assert.equal(listValue(await h.client.request({ op: 'list', appId: again.appId })).sessions[0].id, sessionValue(created).id);
  h.client.disconnect();
  assert.equal(h.runtime.liveOwnedChildren(), 1);
  assert.equal(h.launchCalls, 0);
  await h.client.stop();
  assert.equal(h.stopCalls, 1);
  assert.equal(h.runtime.liveOwnedChildren(), 0);
  await assert.rejects(h.client.initialize(), { code: 'STOPPED' });
  assert.equal(h.launchCalls, 0);
});
test('restart updates identity and list, rejects old operations without replaying them', async t => {
  const h = await harness(t),
    old = await h.client.initialize(),
    states: ServiceState[] = [];
  h.client.onState(s => states.push(s));
  await h.client.request({ op: 'create', appId: old.appId, requestId: 'old', cwd: h.profile, title: 'Old' });
  await h.restart();
  await waitFor(() => states.some(s => s.state === 'ready' && s.identity.appId !== old.appId));
  const fresh = await h.client.initialize();
  assert.notEqual(fresh.appId, old.appId);
  const result = await h.client.request({
    op: 'create',
    appId: old.appId,
    requestId: 'stale',
    cwd: h.profile,
    title: 'Stale',
  });
  assert.equal(result.ok, false);
  assert.equal(failureOf(result).code, 'STALE_APP');
  assert.deepEqual(listValue(await h.client.request({ op: 'list', appId: fresh.appId })).sessions, []);
  assert.equal(h.runtime.liveOwnedChildren(), 0);
});
test('incompatible authenticated service is reported without stop or replacement', async t => {
  const h = await harness(t);
  Object.assign(h.descriptor, { protocolVersion: 3, minProtocolVersion: 3, maxProtocolVersion: 3 });
  await assert.rejects(h.client.initialize(), { code: 'UPGRADE_REQUIRED' });
  assert.equal(h.stopCalls, 0);
  assert.equal(h.launchCalls, 0);
  assert.equal(h.runtime.server.status().running, true);
});
const SavedFolders = z.object({ folders: z.record(z.string(), z.object({ path: z.string() })) });
test('workspace folder from desktop is validated and saved by shared runtime', async t => {
  const h = await harness(t),
    identity = await h.client.initialize();
  const command = {
    op: 'workspace-folder',
    appId: identity.appId,
    requestId: 'folder',
    workspace: { workspaceId: 'T123456', workspaceName: 'Fixture' },
    cwd: h.profile,
  };
  assert.equal((await h.client.request(command)).ok, true);
  assert.equal((await h.client.request({ ...command, requestId: 'invalid', cwd: 'relative' })).ok, false);
  const saved = SavedFolders.parse(JSON.parse(fs.readFileSync(path.join(h.profile, 'workspace-folders.json'), 'utf8')));
  assert.equal(saved.folders.T123456.path, fs.realpathSync(h.profile));
});

// The subset of the service client the Electron shell uses; fakes implement only this.
interface ShellClient {
  initialize(): Promise<object>;
  disconnect(): void;
  subscribe(listener: (event: ServiceEvent) => void): () => unknown;
  onState(listener: (state: ServiceState) => void): () => unknown;
  request?(raw: unknown): Promise<unknown>;
  stop?(): Promise<void>;
}
interface ShellUpdates {
  status(): { state: string; canInstall: boolean };
  action(action: string): Promise<unknown>;
  start(): void;
  storeUrl: string | null;
}
interface MenuEntry {
  role?: unknown;
  label?: unknown;
  click?: () => unknown;
}
type IpcHandler = (event: { sender: object; senderFrame: object }, ...args: unknown[]) => unknown;
function isMenuEntry(value: unknown): value is MenuEntry {
  return isRecord(value) && (!('click' in value) || value.click === undefined || typeof value.click === 'function');
}
function isMenuTemplate(value: unknown): value is MenuEntry[] {
  return Array.isArray(value) && value.every((item: unknown) => isMenuEntry(item));
}
function isTerminalApp(value: unknown): value is { startTerminalApp(): Promise<void> } {
  return isRecord(value) && typeof value.startTerminalApp === 'function';
}
const ShellIdentity = z.looseObject({ appId: z.string() });
const ShellResult = z.looseObject({ ok: z.boolean() });

async function launchShell(client: ShellClient, profile: string, updates?: ShellUpdates) {
  const handlers = new Map<string, IpcHandler>();
  let win: Window | undefined,
    tray: Tray | undefined,
    confirmations = 0,
    quits = 0,
    dockHides = 0,
    applicationMenu: MenuEntry[] | undefined,
    menu: MenuEntry[] | undefined,
    focusSteals = 0;
  const activationPolicies: string[] = [];
  const sent: [string, unknown][] = [];
  const windowOptions: Record<string, unknown>[] = [];
  const currentWindow = (): Window => {
    if (!win) throw Error('Shell did not create its window');
    return win;
  };
  const currentTray = (): Tray => {
    if (!tray) throw Error('Shell did not create its tray');
    return tray;
  };
  const app = Object.assign(new EventEmitter(), {
    getPath: (name: string) => (name === 'appData' ? path.dirname(profile) : profile),
    setName() {},
    setPath() {},
    setAppLogsPath() {},
    requestSingleInstanceLock: () => true,
    whenReady: async () => {},
    dock: { hide() { dockHides++; } },
    setActivationPolicy(policy: string) { activationPolicies.push(policy); },
    focus() { focusSteals++; },
    quit() {
      quits++;
    },
    exit() {},
  });
  class Window extends EventEmitter {
    visible = false;
    webContents = Object.assign(new EventEmitter(), {
      session: Object.assign(new EventEmitter(), {
        setPermissionRequestHandler() {},
        setPermissionCheckHandler() {},
      }),
      setWindowOpenHandler() {},
      mainFrame: { url: pathToFileURL(path.resolve(__dirname, '../index.html')).href },
      send(channel: string, value: unknown) { sent.push([channel, value]); },
      reload() {},
    });
    bounds = { x: 0, y: 0, width: 0, height: 0 };
    constructor(options: Record<string, unknown>) {
      super();
      windowOptions.push(options);
      win = this;
    }
    hide() {
      this.visible = false;
      this.emit('hide');
    }
    show() {
      this.visible = true;
    }
    focus() {}
    setBounds(bounds: { x: number; y: number; width: number; height: number }) { this.bounds = bounds; }
    getBounds() { return this.bounds; }
    isMinimized() { return false; }
    restore() {}
    isVisible() {
      return this.visible;
    }
    isDestroyed() {
      return false;
    }
    async loadFile() {}
  }
  class Tray extends EventEmitter {
    constructor() {
      super();
      tray = this;
    }
    setTitle() {}
    setToolTip() {}
    destroy() {}
    getBounds() {
      return { x: 0, y: 0, width: 20, height: 20 };
    }
    popUpContextMenu(value: unknown) {
      menu = isMenuTemplate(value) ? value : undefined;
    }
  }
  const electron = {
    app,
    BrowserWindow: Window,
    Tray,
    nativeImage: { createFromDataURL() {} },
    screen: { getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1440, height: 875 } }] },
    systemPreferences: { getAnimationSettings: () => ({ shouldRenderRichAnimation: true }) },
    ipcMain: { handle: (name: string, handler: IpcHandler) => handlers.set(name, handler) },
    Menu: {
      setApplicationMenu(value: unknown) { applicationMenu = isMenuTemplate(value) ? value : undefined; },
      buildFromTemplate: (value: unknown) => value,
    },
    dialog: {
      showOpenDialog: async () => ({ canceled: false, filePaths: [profile] }),
      showMessageBox: async () => {
        confirmations++;
        return { response: 1 };
      },
      showErrorBox() {},
    },
  };
  const module: { exports: unknown } = { exports: {} };
  const filename = path.resolve(__dirname, '../terminal/desktop.cjs');
  vm.runInNewContext(
    fs.readFileSync(filename, 'utf8'),
    {
      require: (id: string): unknown =>
        updates && id === path.join(path.dirname(filename), 'native-updates.cjs')
          ? { createNativeUpdates: async () => updates }
          : id === 'electron'
          ? electron
          : id === './service-client.cjs'
            ? { createServiceClient: () => client }
            : id.startsWith('./')
              ? require(path.join(path.dirname(filename), id))
              : require(id),
      module,
      __dirname: path.dirname(filename),
      process: { platform: process.platform, env: { SLACK_TERMINAL_INSTALLED: '1' }, pid: process.pid, stdout: { write() {} }, on() {} },
    },
    { filename },
  );
  if (!isTerminalApp(module.exports)) throw Error('desktop.cjs did not export startTerminalApp');
  await module.exports.startTerminalApp();
  return {
    app,
    get win() { return currentWindow(); },
    get tray() { return currentTray(); },
    handlers,
    get applicationMenu() {
      if (!applicationMenu) throw Error('Application menu was not set');
      return applicationMenu;
    },
    get dockHides() { return dockHides; },
    get focusSteals() { return focusSteals; },
    sent,
    windowOptions,
    get activationPolicies() { return activationPolicies; },
    get confirmations() {
      return confirmations;
    },
    get quits() {
      return quits;
    },
    async invoke(name: string, ...args: unknown[]): Promise<unknown> {
      const handler = handlers.get('noscratch:' + name);
      if (!handler) throw Error(`No handler for noscratch:${name}`);
      const window = currentWindow();
      return handler(
        { sender: window.webContents, senderFrame: window.webContents.mainFrame },
        ...args,
      );
    },
    menu(): MenuEntry[] {
      currentTray().emit('right-click');
      if (!menu) throw Error('Tray menu was not shown');
      return menu;
    },
  };
}
test('initial window lets the renderer own the first service handshake; tray reopen reconnects', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-terminal-shell-start-'));
  t.after(() => fs.rmSync(profile, {recursive:true,force:true}));
  let initializes = 0;
  const client: ShellClient = {
    initialize: async () => { initializes++; return {}; },
    request: async () => ({ok:true,value:null}), disconnect() {},
    subscribe: () => () => {}, onState: () => () => {}, stop: async () => {},
  };
  const shell = await launchShell(client, profile);
  assert.equal(shell.dockHides, 0);
  assert.deepEqual(shell.activationPolicies, process.platform === 'darwin' ? ['regular'] : []);
  assert.ok(shell.applicationMenu.some(item => item.role === 'appMenu'));
  assert.equal(initializes, 0);
  // The tray brings the regular window forward; it never hides it.
  shell.tray.emit('click');
  shell.tray.emit('click');
  assert.equal(shell.win.isVisible(), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(initializes, 2);
  await shell.invoke('hide');
  shell.app.emit('activate');
  assert.equal(shell.win.isVisible(), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(initializes, 3);
});
test('actual Electron handlers close only the client; explicit stop menu is separate and legacy IPC is absent', async t => {
  const h = await harness(t);
  const shell = await launchShell(h.client, h.profile),
    identity = ShellIdentity.parse(await shell.invoke('initialize'));
  await shell.invoke('request', {
    op: 'create',
    appId: identity.appId,
    requestId: 'shell',
    cwd: h.profile,
    title: 'Retained',
  });
  for (const name of ['offer', 'lan', 'revoke', 'settings'])
    assert.equal(shell.handlers.has('noscratch:' + name), false);
  const requestHandler = shell.handlers.get('noscratch:request');
  if (!requestHandler) throw Error('No handler for noscratch:request');
  await assert.rejects(
    Promise.resolve(requestHandler({ sender: {}, senderFrame: shell.win.webContents.mainFrame }, {})),
    /Untrusted sender/,
  );
  await shell.invoke('hide');
  assert.equal(h.runtime.liveOwnedChildren(), 1);
  assert.equal(h.stopCalls, 0);
  assert.equal(ShellResult.parse(await shell.invoke('request',{op:'list',appId:identity.appId})).ok,true);
  shell.tray.emit('click');
  await shell.invoke('initialize');
  await shell.invoke('quit');
  assert.equal(shell.quits, 1);
  assert.equal(shell.confirmations, 0);
  assert.equal(h.stopCalls, 0);
  assert.equal(h.runtime.liveOwnedChildren(), 1);
  const second = await launchShell(h.client, h.profile);
  await second.invoke('initialize');
  const stopItem = second
    .menu()
    .find(item => item.label === '共有サーバーを停止…');
  if (!stopItem?.click) throw Error('Stop menu item is missing');
  await stopItem.click();
  await waitFor(() => h.stopCalls === 1 && h.runtime.liveOwnedChildren() === 0);
  assert.equal(second.confirmations, 1);
});

// Renderer transport module surface used below (terminal/transport.ts, loaded after type erasure).
interface RendererIdentity { appId: string; clientId: string; cwd: string }
interface RendererTransport {
  readonly identity: RendererIdentity;
  onState(listener: (state: string) => void): () => void;
  close(): void;
}
// Only the two functions are claimed; what they resolve is checked by rendererIdentity/rendererTransport.
interface RendererTransportModule {
  initializeBridge(bridge: { initialize(): Promise<RendererIdentity> }, retryMs: number): unknown;
  createTransport(): unknown;
}
function isRendererTransportModule(value: unknown): value is RendererTransportModule {
  return isRecord(value) && typeof value.initializeBridge === 'function' && typeof value.createTransport === 'function';
}
function isRendererIdentity(value: unknown): value is RendererIdentity {
  return isRecord(value) && typeof value.appId === 'string' && typeof value.clientId === 'string' && typeof value.cwd === 'string';
}
function isRendererTransport(value: unknown): value is RendererTransport {
  return isRecord(value) && isRendererIdentity(value.identity) && typeof value.onState === 'function' && typeof value.close === 'function';
}
function rendererIdentity(value: unknown): RendererIdentity {
  if (!isRendererIdentity(value)) throw new TypeError('initializeBridge resolved an unexpected identity');
  return value;
}
function rendererTransport(value: unknown): RendererTransport {
  if (!isRendererTransport(value)) throw new TypeError('createTransport resolved an unexpected transport');
  return value;
}
type BridgeState = { state: string; identity?: RendererIdentity };
test('renderer transport observes disconnect during initialize and refreshes identity before ready', async () => {
  let listener: ((state: BridgeState) => void) | null | undefined,
    disconnects = 0;
  const filename = path.resolve(__dirname, '../terminal/transport.ts');
  const loaded = loadTranspiled(
    filename,
    { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    (id, fallback) => fallback(id),
  );
  if (!isRendererTransportModule(loaded)) throw Error('transport.ts did not export the renderer transport');
  const restoreWindow = replaceGlobal('window', {
    noscratch: {
      onState(fn: (state: BridgeState) => void) {
        listener = fn;
        return () => {
          listener = null;
        };
      },
      async initialize() {
        listener?.({ state: 'disconnected' });
        return { appId: 'old', clientId: 'client', cwd: '/tmp' };
      },
      disconnect: async () => {
        disconnects++;
      },
      request: async () => ({ ok: true, value: null }),
      subscribe: () => () => {},
    },
  });
  try {
    let attempts = 0;
    const recovered = rendererIdentity(await loaded.initializeBridge({initialize: async () => {
      attempts++;
      return attempts === 1 ? new Promise<RendererIdentity>(() => {}) : {appId:'retry',clientId:'retry-client',cwd:'/retry'};
    }}, 1));
    assert.equal(recovered.appId, 'retry');
    assert.equal(attempts, 2);
    const transport = rendererTransport(await loaded.createTransport());
    await new Promise(resolve => setImmediate(resolve));
    const states: [string, string][] = [];
    transport.onState(state => states.push([state, transport.identity.appId]));
    assert.deepEqual(states, [['disconnected', 'old']]);
    if (!listener) throw Error('Bridge state listener was not registered');
    listener({ state: 'ready', identity: { appId: 'new', clientId: 'new-client', cwd: '/new' } });
    assert.deepEqual(states[1], ['ready', 'new']);
    transport.close();
    assert.equal(disconnects, 1);
    assert.equal(listener, null);
  } finally {
    restoreWindow();
  }
});
test('desktop reconnect retains large terminal scrollback snapshots', async t => {
  const h = await harness(t),
    identity = await h.client.initialize();
  const created = await h.client.request({
    op: 'create',
    appId: identity.appId,
    requestId: 'scroll',
    cwd: h.profile,
    title: 'Scrollback',
  });
  h.client.disconnect();
  const text = Array.from(
    { length: 1900 },
    (_, index) => `${String(index).padStart(4, '0')} ${'abcdef'.repeat(11)}\r\n`,
  ).join('');
  h.runtime.processes[0].emit(text);
  await new Promise(resolve => setTimeout(resolve, 50));
  const again = await h.client.initialize();
  const attached = await h.client.request({
    op: 'attach',
    appId: again.appId,
    sessionId: sessionValue(created).id,
    generation: sessionValue(created).generation,
  });
  assert.equal(attached.ok, true);
  assert.ok(snapshotValue(attached).ansi.length > 128 * 1024);
  assert.match(snapshotValue(attached).ansi, /1899/);
});
test('quitting Electron retains the actual shared reply worker and its binding', async t => {
  const target: BoundTarget = {
    provider: 'slack',
    connectionId: 'fixture',
    accountId: 'U123456',
    workspaceId: 'T123456',
    conversationId: 'C123456',
    threadId: '1710000000.000001',
    messageId: '1710000000.000001',
  };
  const h = await harness(t, { resolveCapture: async () => ({ target }) }),
    shell = await launchShell(h.client, h.profile),
    identity = ShellIdentity.parse(await shell.invoke('initialize'));
  await h.client.request({
    op: 'workspace-folder',
    appId: identity.appId,
    requestId: 'folder',
    workspace: { workspaceId: target.workspaceId, workspaceName: 'Fixture' },
    cwd: h.profile,
  });
  const reply = await h.client.request({
    op: 'reply-start',
    appId: identity.appId,
    requestId: 'reply',
    issuedAt: 0,
    captureId: 'fixture-capture',
    context: {
      workspaceId: target.workspaceId,
      workspaceName: 'Fixture',
      channelId: target.conversationId,
      threadTs: target.threadId,
      messageTs: target.messageId,
      messages: [{ ts: target.messageId, author: 'Fixture', text: 'Draft only' }],
      completeness: 'complete',
      note: '',
    },
  });
  assert.equal(reply.ok, true);
  assert.equal(h.runtime.liveOwnedChildren(), 1);
  await shell.invoke('quit');
  assert.equal(h.stopCalls, 0);
  assert.equal(h.runtime.liveOwnedChildren(), 1);
  assert.equal(h.runtime.manager.list()[0].id, sessionValue(reply).id);
  const restored = await h.client.initialize();
  assert.equal(listValue(await h.client.request({ op: 'list', appId: restored.appId })).sessions[0].id, sessionValue(reply).id);
});
test('initial authentication failure stays blocked without scheduling service retries', async t => {
  const h = await harness(t);
  let ensures = 0;
  const states: string[] = [];
  fs.writeFileSync(path.join(h.profile, 'management-credential.json'), JSON.stringify({ token: '0'.repeat(64) }), {
    mode: 0o600,
  });
  const client = createServiceClient({
    profile: h.profile,
    reconnectMs: 5,
    ensureService: async () => {
      ensures++;
      return h.descriptor;
    },
  });
  t.after(() => client.disconnect());
  client.onState(value => states.push(value.state));
  await assert.rejects(client.initialize(), { code: 'AUTH_FAILED' });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(ensures, 1);
  assert.equal(states.at(-1), 'auth-failed');
});

test('native first show waits for renderer initialize; later reopen reconnects', async t => {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'native-first-show-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  let initializes=0;
  const client: ShellClient={
    async initialize(){initializes++;return {appId:'app',clientId:'client',cwd:directory};},
    disconnect(){},subscribe(){return()=>{};},onState(){return()=>{};},
  };
  const shell=await launchShell(client,path.join(directory,'Slack Terminal'));
  assert.equal(initializes,0,'first show must not publish ready before renderer subscribes');
  const identity=ShellIdentity.parse(await shell.invoke('initialize'));
  assert.equal(initializes,1);
  assert.equal(identity.appId,'app');
  await shell.invoke('hide');
  shell.tray.emit('click');
  await new Promise(setImmediate);
  assert.equal(initializes,2,'reopening an existing renderer must reconnect');
});

test('native tray offers install retry when a downloaded update failed admission',async t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'native-update-tray-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 const actions: string[]=[],updates: ShellUpdates={status:()=>({state:'error',canInstall:true}),action:async a=>actions.push(a),start(){},storeUrl:null};
 const client: ShellClient={async initialize(){return {appId:'app',clientId:'client',cwd:directory};},disconnect(){},subscribe(){return()=>{};},onState(){return()=>{};}};
 const shell=await launchShell(client,path.join(directory,'Slack Terminal'),updates);const retry=shell.menu().find(item=>item.label==='更新して再起動');assert.ok(retry);if(!retry.click)throw Error('Retry menu item has no action');retry.click();await new Promise(setImmediate);assert.deepEqual(actions,['install']);
});

test('disconnected request is a structured state, not an Electron exception; commands are not replayed',async t=>{
 const h=await harness(t),identity=await h.client.initialize();h.client.disconnect();
 const result=await h.client.request({op:'list',appId:identity.appId});assert.equal(result.ok,false);assert.equal(failureOf(result).code,'CONNECTION_PENDING');
 assert.equal(h.runtime.liveOwnedChildren(),0);assert.equal(h.launchCalls,0);
});

test('regular window remembers its bounds; reveal events bring it forward and select the session', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'native-reveal-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const profile = path.join(directory, 'Slack Terminal');
  let emit: ((event: ServiceEvent) => void) | undefined, state: ((value: ServiceState) => void) | undefined;
  const requests: unknown[] = [];
  const client: ShellClient = {
    async initialize() { return { appId: 'app', clientId: 'client', cwd: directory }; },
    async request(raw: unknown) {
      requests.push(raw);
      return { ok: true, value: isRecord(raw) && raw.op === 'reply-list' ? { replies: [], pending: [] } : { appId: 'app', sessions: [] } };
    },
    disconnect() {},
    subscribe(listener) { emit = listener; return () => {}; },
    onState(listener) { state = listener; return () => {}; },
  };
  const shell = await launchShell(client, profile);
  const options = shell.windowOptions[0];
  assert.equal(options?.titleBarStyle, 'hiddenInset');
  assert.equal(options?.frame, undefined);
  assert.deepEqual([options?.width, options?.height, options?.minWidth, options?.minHeight], [1180, 760, 760, 480]);
  if (!emit || !state) throw Error('Shell did not subscribe');
  state({ state: 'ready', identity: { appId: 'app', clientId: 'client', cwd: directory } });
  await new Promise(setImmediate);
  assert.ok(requests.some(raw => isRecord(raw) && raw.op === 'reply-list' && raw.appId === 'app'));
  await shell.invoke('hide');
  const steals = shell.focusSteals;
  emit({ type: 'reply-meta', meta: { sessionId: 's1', generation: 'g1', provider: 'slack', workspaceName: 'Acme', conversationLabel: 'Acme', llm: 'claude', startedAt: Date.now() + 1000 } });
  assert.equal(shell.win.isVisible(), true);
  assert.ok(shell.focusSteals > steals || process.platform !== 'darwin');
  assert.deepEqual(shell.sent.filter(([channel]) => channel === 'noscratch:select'), [['noscratch:select', 's1']]);
  await shell.invoke('hide');
  emit({ type: 'reveal', sessionId: 's1' });
  assert.equal(shell.win.isVisible(), true);
  assert.equal(shell.sent.filter(([channel]) => channel === 'noscratch:select').length, 2);
  shell.win.setBounds({ x: 40, y: 50, width: 900, height: 600 });
  shell.win.emit('close', { preventDefault() {} });
  const saved = z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() })
    .parse(JSON.parse(fs.readFileSync(path.join(profile, 'window-state.json'), 'utf8')));
  assert.deepEqual(saved, { x: 40, y: 50, width: 900, height: 600 });
});

test('offline mode only attaches to a running service and never starts one (no LaunchAgent)', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'noscratch-offline-client-'));
  fs.chmodSync(profile, 0o700);
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  await assert.rejects(attachOnlyService({ profile, explicitStart: true }), { code: 'SERVICE_UNAVAILABLE', message: /pnpm dev/ });
  let launched = 0;
  const client = createServiceClient({ profile, offline: true, ensureService: async () => { launched++; throw Error('must not launch'); }, reconnectMs: 5 });
  t.after(() => client.disconnect());
  await assert.rejects(client.initialize({ explicitStart: true }), { code: 'SERVICE_UNAVAILABLE' });
  assert.equal(launched, 0);
  assert.equal(fs.existsSync(path.join(profile, 'service-start.json')), false);
});
