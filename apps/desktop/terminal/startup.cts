import * as fs from 'node:fs';
import * as path from 'node:path';
import type { App, Dialog } from 'electron';

type StartupApp = Pick<App, 'getPath' | 'whenReady' | 'exit'>;
type StartupDialog = Pick<Dialog, 'showErrorBox'>;
export interface StartupOptions {
  load?: () => unknown;
  app?: StartupApp;
  dialog?: StartupDialog;
  profile?: string;
}
// Claims only that startTerminalApp is callable; its result is awaited without further assumptions.
function isDesktopModule(value: unknown): value is { startTerminalApp: (...args: unknown[]) => unknown } {
  return typeof value === 'object' && value !== null && 'startTerminalApp' in value && typeof value.startTerminalApp === 'function';
}
function hasFunctions(value: unknown, keys: readonly string[]): boolean {
  return typeof value === 'object' && value !== null && keys.every(key => typeof Reflect.get(value, key) === 'function');
}
// Checks every member the claimed StartupApp/StartupDialog types expose.
function isElectronMain(value: unknown): value is { app: StartupApp; dialog: StartupDialog } {
  return typeof value === 'object' && value !== null && 'app' in value && 'dialog' in value &&
    hasFunctions(value.app, ['getPath', 'whenReady', 'exit']) && hasFunctions(value.dialog, ['showErrorBox']);
}
function loadDesktop(): Promise<void> {
  const loaded: unknown = require('./desktop.cjs');
  if (!isDesktopModule(loaded)) throw Error('Desktop application module unavailable');
  return Promise.resolve(loaded.startTerminalApp()).then(() => undefined);
}
function stackOf(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'stack' in error ? error.stack : undefined;
}
// This entry must remain dependency-free: even a missing application module
// must produce a visible error rather than a hidden menu-bar-only process.
export async function start({load = loadDesktop,app,dialog,profile}: StartupOptions = {}): Promise<boolean> {
  if (!app || !dialog) {
    const electron: unknown = require('electron');
    if (!isElectronMain(electron)) throw Error('Electron main process required');
    app ||= electron.app;
    dialog ||= electron.dialog;
  }
  const electronApp = app, electronDialog = dialog;
  try {
    await load();
    return true;
  } catch (error) {
    let log: string | null = null;
    try {
      profile ||= path.join(electronApp.getPath('appData'),'Slack Terminal');
      fs.mkdirSync(profile,{recursive:true,mode:0o700});
      log = path.join(profile,'startup-error.log');
      const detail = String(stackOf(error) || error).slice(0,16000);
      const file = fs.openSync(log,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_NOFOLLOW,0o600);
      try { fs.fchmodSync(file,0o600);fs.writeFileSync(file,new Date().toISOString()+'\n'+detail+'\n'); }
      finally { fs.closeSync(file); }
    } catch { log = null; }
    try {
      await electronApp.whenReady();
      electronDialog.showErrorBox('Noscratchを起動できませんでした',
        'アプリの起動処理に失敗しました。最新版をダウンロードして入れ直してください。\n設定とペアリングは削除しないでください。'+
        (log?'\n\nサポート用の診断ログ：\n'+log:''));
    } catch { /* A failed error dialog must still terminate the failed process. */ }
    electronApp.exit(1);
    return false;
  }
}
