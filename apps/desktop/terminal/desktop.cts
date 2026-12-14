import {
  app,
  BrowserWindow,
  Tray,
  nativeImage,
  screen,
  systemPreferences,
  ipcMain,
  dialog,
  Menu,
  shell,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
} from "electron";
import * as path from "node:path";
import * as fs from "node:fs";
import { pathToFileURL } from "node:url";
import { createObservability, installFatalHandlers, offlineMode, OFFLINE_HOST_RESOLVER_RULES } from "@slack-terminal/runtime/observability";
import { createServiceClient } from "./service-client.cjs";
import { createRevealController } from "./reveal.cjs";
import { createTrayActivity } from "./tray-activity.cjs";
import { MIN_WINDOW_SIZE, loadWindowState, saveWindowState, type Rect } from "./window-state.cjs";
import type * as NativeUpdatesModule from "./native-updates.cjs";

function isNativeUpdatesModule(value: unknown): value is Pick<typeof NativeUpdatesModule, "createNativeUpdates"> {
  return typeof value === "object" && value !== null && "createNativeUpdates" in value && typeof value.createNativeUpdates === "function";
}
// Resolved beside this file at run time so relocated desktop closures load their own copy.
function loadNativeUpdates(): Pick<typeof NativeUpdatesModule, "createNativeUpdates"> {
  const loaded: unknown = require(path.join(__dirname, "native-updates.cjs"));
  if (!isNativeUpdatesModule(loaded)) throw Error("Native updates module unavailable");
  return loaded;
}
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
const UPDATE_ACTIONS = ["check", "download", "install"] as const;
const DIAGNOSTIC_CODES = ["RENDERER_ERROR", "UNHANDLED_REJECTION"] as const;
function isUpdateAction(value: unknown): value is (typeof UPDATE_ACTIONS)[number] {
  return UPDATE_ACTIONS.some(action => action === value);
}
function isDiagnosticCode(value: unknown): value is (typeof DIAGNOSTIC_CODES)[number] {
  return DIAGNOSTIC_CODES.some(code => code === value);
}
function developmentRendererUrl(value: string | undefined): string | null {
  if (value === undefined || value === "") return null;
  const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/$/.exec(value);
  const port = match ? Number(match[1]) : 0;
  if (port < 1 || port > 65535) throw Error("Invalid development renderer URL");
  return value;
}
async function startTerminalApp(): Promise<void> {
  // Offline mode (`pnpm dev`): besides the disabled telemetry and updater, Chromium resolves no
  // host but loopback, so nothing a window loads can leave this Mac.
  if (offlineMode()) app.commandLine.appendSwitch("host-resolver-rules", OFFLINE_HOST_RESOLVER_RULES);
  const installed = process.env.SLACK_TERMINAL_INSTALLED === "1";
  const root = installed ? app.getPath("home") : fs.realpathSync(
    process.env.SLACK_TERMINAL_ROOT || path.resolve(__dirname, "../../../.."),
  );
  if (!installed && !fs.existsSync(path.join(root, "docs/slack-extension-terminal-direction.md")))
    throw Error("Slack Extension checkout required");
  const profile = installed ? path.join(app.getPath("appData"), "Slack Terminal") : path.join(root, ".dwarf/terminal/profile");
  // Checkout-only development renderer (Vite HMR on loopback); ignored by installed apps.
  const devRenderer = installed ? null : developmentRendererUrl(process.env.NOSCRATCH_DEV_RENDERER_URL);
  const rendererUrl = devRenderer ?? pathToFileURL(path.join(path.dirname(__dirname), "index.html")).href;
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  app.setName("Noscratch");
  app.setPath("userData", profile);
  app.setPath("sessionData", path.join(profile, "browser"));
  app.setAppLogsPath(path.join(profile, "logs"));
  if (!app.requestSingleInstanceLock()) {
    dialog.showErrorBox?.("Noscratch", "別のウィンドウでアプリが起動しています。旧版を利用中の場合は作業を保存して終了してから、Noscratchを起動してください。");
    app.exit(0);
    return;
  }
  await app.whenReady();
  if (process.platform === "darwin") app.setActivationPolicy("regular");
  const applicationMenu: MenuItemConstructorOptions[] = [
    ...(process.platform === "darwin" ? [{ role: "appMenu" } satisfies MenuItemConstructorOptions] : []),
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(applicationMenu));
  const telemetry=createObservability({profile,configFile:path.join(process.resourcesPath||'', 'shared-runtime/observability.json'),release:app.getVersion?.()||'0.0.0'});
  installFatalHandlers({telemetry,exit:(code: number)=>app.exit(code)});
  let win: BrowserWindow | undefined;
  let quitting = false,
    tray: Tray | undefined;
  const updates = await loadNativeUpdates().createNativeUpdates({
    app, profile, resourcesPath: process.resourcesPath,
    onState: state => { if (win && !win.isDestroyed()) win.webContents.send("noscratch:update-state", {...state,errorReportingConfigured:telemetry.status().configured}); },
    beforeInstall: async () => { quitting = true; client.disconnect(); },
    onInstallFailure: async () => { quitting = false; await client.initialize(); },
  });
  const client = createServiceClient({ profile,reportError:telemetry.report });
  // A regular macOS window (Dock, resizable, remembered bounds); closing hides it.
  const workAreas = (): Rect[] => screen.getAllDisplays().map(display => display.workArea);
  const mainWindow = new BrowserWindow({
    ...loadWindowState(profile, workAreas()),
    minWidth: MIN_WINDOW_SIZE.width,
    minHeight: MIN_WINDOW_SIZE.height,
    show: false,
    titleBarStyle: "hiddenInset",
    resizable: true,
    title: "Noscratch",
    backgroundColor: "#0f1115",
    webPreferences: {
      preload: path.join(path.dirname(__dirname), "preload.cjs"),
      additionalArguments: ["--terminal-ui"],
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  win = mainWindow;
  const ownSession = mainWindow.webContents.session;
  ownSession.setPermissionRequestHandler((_w, _p, cb) => cb(false));
  ownSession.setPermissionCheckHandler(() => false);
  ownSession.on("will-download", (e) => e.preventDefault());
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.on("will-navigate", (e) => e.preventDefault());
  mainWindow.webContents.on("will-attach-webview", (e) => e.preventDefault());
  const allowed = (event: IpcMainInvokeEvent): boolean =>
    event.sender === mainWindow.webContents &&
    event.senderFrame === mainWindow.webContents.mainFrame &&
    event.senderFrame.url === rendererUrl;
  const handle = (name: string, fn: (...args: unknown[]) => unknown): void =>
    ipcMain.handle("noscratch:" + name, async (event, ...args: unknown[]) => {
      if (!allowed(event)) throw Error("Untrusted sender");
      return fn(...args);
    });
  handle("initialize", () => client.initialize());
  handle("update-status", () => ({...updates.status(),errorReportingConfigured:telemetry.status().configured}));
  handle("update-action", action => {
    if (!isUpdateAction(action)) throw Error("Invalid update action");
    return updates.action(action);
  });
  handle("extension-install", () => { if (updates.storeUrl) return shell.openExternal(updates.storeUrl); });
  handle("diagnostic",code=>{if(!isDiagnosticCode(code))return;telemetry.report({code},{surface:'renderer',operation:'unknown'});});
  handle("request", (command) => client.request(command));
  handle("focus-tab", async (sessionId) => {
    if (typeof sessionId !== "string") throw Error("Invalid session");
    const identity = await client.initialize();
    return client.request({ op: "reply-focus-tab", appId: identity.appId, sessionId });
  });
  handle("disconnect", () => client.disconnect());
  handle("directory", async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ["openDirectory"],
      defaultPath: root,
    });
    return result.canceled ? null : result.filePaths[0];
  });
  // Files to attach to a waiting send; the runtime checks each path again.
  handle("files", async () => {
    const result = await dialog.showOpenDialog(mainWindow, { properties: ["openFile", "multiSelections"] });
    return result.canceled ? [] : result.filePaths.slice(0, 10);
  });
  const rememberBounds = (): void => {
    try { saveWindowState(profile, mainWindow.getBounds()); }
    catch (error) { telemetry.report(error, { surface: "native", operation: "window-state" }); }
  };
  mainWindow.on("moved", rememberBounds);
  mainWindow.on("resized", rememberBounds);
  const hide = (): void => {
    mainWindow.hide();
  };
  handle("hide", hide);
  async function quit(): Promise<void> {
    if (quitting) return;
    quitting = true;
    rememberBounds();
    trayActivity?.dispose();
    client.disconnect();
    tray?.destroy();
    await telemetry.flush();
    app.quit();
  }
  async function stopServer(): Promise<void> {
    const result = await dialog.showMessageBox(mainWindow, {
      type: "warning",
      buttons: ["キャンセル", "サーバーを停止"],
      defaultId: 0,
      cancelId: 0,
      message: "共有サーバーとすべての端末を停止しますか？",
      detail: "ブラウザー拡張の端末も停止します。再開には明示的な開始が必要です。",
    });
    if (result.response === 1) {
      try { await client.stop(); }
      catch (error) { dialog.showErrorBox("サーバーを停止できませんでした", errorMessage(error)); }
    }
  }
  handle("quit", quit);
  app.on("before-quit", (event) => {
    if (!quitting) {
      event.preventDefault();
      void quit();
    }
  });
  mainWindow.on("close", (event) => {
    rememberBounds();
    if (!quitting) {
      event.preventDefault();
      hide();
    }
  });
  // Brings the window to the front (even from another app) and asks the
  // renderer to select the reply session.
  function revealSession(sessionId: string): void {
    if (mainWindow.isDestroyed()) return;
    show({ initialize: false });
    if (process.platform === "darwin") app.focus({ steal: true });
    mainWindow.webContents.send("noscratch:select", sessionId);
  }
  const reveal = createRevealController({ reveal: revealSession, now: Date.now });
  // Running sessions drive the menu bar animation.
  const running = new Map<string, boolean>();
  let trayActivity: ReturnType<typeof createTrayActivity> | undefined;
  const countRunning = (): void => {
    trayActivity?.setRunning([...running.values()].filter(Boolean).length);
  };
  // Keep the management connection alive while hidden; hiding never stops work.
  client.subscribe((event) => {
    if (event.type === "session") { running.set(event.session.id, event.session.state === "running"); countRunning(); }
    else if (event.type === "removed") { running.delete(event.sessionId); countRunning(); }
    reveal.handle(event);
    if (!mainWindow.isDestroyed()) mainWindow.webContents.send("noscratch:event", event);
  });
  client.onState((state) => {
    if (state.state === "ready") {
      // Replies listed after a (re)connect are known, not new: they never reveal.
      reveal.connected();
      const appId = state.identity.appId;
      void client.request({ op: "reply-list", appId }).then(result => {
        if (result.ok && result.value && "replies" in result.value) reveal.listed(result.value.replies);
      }).catch(() => {});
      void client.request({ op: "list", appId }).then(result => {
        if (!result.ok || !result.value || !("sessions" in result.value)) return;
        running.clear();
        for (const session of result.value.sessions) running.set(session.id, session.state === "running");
        countRunning();
      }).catch(() => {});
    }
    if (!mainWindow.isDestroyed()) mainWindow.webContents.send("noscratch:state", state);
  });
  const icon = nativeImage.createFromDataURL(
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
  );
  const menuTray = new Tray(icon);
  tray = menuTray;
  menuTray.setTitle(">_");
  menuTray.setToolTip("Noscratch");
  trayActivity = createTrayActivity(menuTray, {
    intervalMs: 400,
    richAnimations: () => systemPreferences.getAnimationSettings().shouldRenderRichAnimation,
  });
  countRunning();
  function show({ initialize = true }: { initialize?: boolean } = {}): void {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    if (initialize) void client.initialize().catch(() => {});
  }
  menuTray.on("click", () => show());
  menuTray.on("right-click", () =>
    menuTray.popUpContextMenu(
      Menu.buildFromTemplate([
        { label: "ターミナルを開く", click: () => show() },
        { label: "共有サーバーを開始", click: () => {
          void client.initialize({ explicitStart: true }).then(() => mainWindow.webContents.reload()).catch((error: unknown) => dialog.showErrorBox("サーバーを開始できませんでした", errorMessage(error)));
        } },
        { label: "共有サーバーを停止…", click: () => void stopServer() },
        { label: "アプリの更新を確認", click: () => { show(); void updates.action("check"); } },
        ...(updates.status().canInstall ? [{ label: "更新して再起動", click: () => void updates.action("install") }] : []),
        { type: "separator" },
        { label: "管理画面を終了", click: () => void quit() },
      ]),
    ),
  );
  app.on("activate", () => show());
  app.on("second-instance", () => show());
  if (devRenderer) await mainWindow.loadURL(devRenderer);
  else await mainWindow.loadFile(path.join(path.dirname(__dirname), "index.html"));
  // The first renderer load initializes after subscribing to state.
  show({ initialize: false });
  const stopUpdates = updates.start();
  app.on("will-quit", () => stopUpdates?.());
  process.stdout.write(
    JSON.stringify({
      event: "terminal-ready",
      pid: process.pid,
      root,
      userData: profile,
      mode: "management-client",
    }) + "\n",
  );
  process.on("SIGTERM", () => { void quit(); });
}
// Assigned as module.exports without an `exports` binding: tests evaluate this
// file in an isolated context that supplies only `module` and `require`.
export = { startTerminalApp };
