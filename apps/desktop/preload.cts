// Sandboxed preload: must stay one self-contained CommonJS file requiring only electron.
import { contextBridge, ipcRenderer, webUtils, type IpcRenderer, type IpcRendererEvent } from 'electron';
// Type-only: erased from the emitted preload. Main validates the session id and parses the Response.
import type { Response } from '@slack-terminal/runtime/types';

type Listener = (value: unknown) => void;
const listen = (channel: string, listener: Listener): (() => IpcRenderer) => {
 const handler = (_event: IpcRendererEvent, value: unknown): void => listener(value);
 ipcRenderer.on(channel, handler);
 return () => ipcRenderer.removeListener(channel, handler);
};
if(process.argv.includes('--terminal-ui')) contextBridge.exposeInMainWorld('noscratch',Object.freeze({
 updateStatus:(): Promise<unknown>=>ipcRenderer.invoke('noscratch:update-status'),updateAction:(action: unknown): Promise<unknown>=>ipcRenderer.invoke('noscratch:update-action',action),
 onUpdateState:(listener: Listener)=>listen('noscratch:update-state',listener),
 installExtension:(): Promise<unknown>=>ipcRenderer.invoke('noscratch:extension-install'),
 reportError:(code: unknown): Promise<unknown>=>ipcRenderer.invoke('noscratch:diagnostic',code),
 initialize:(): Promise<unknown>=>ipcRenderer.invoke('noscratch:initialize'),request:(command: unknown): Promise<unknown>=>ipcRenderer.invoke('noscratch:request',command),
 subscribe:(listener: Listener)=>listen('noscratch:event',listener),
 onState:(listener: Listener)=>listen('noscratch:state',listener),
 onSelect:(listener: Listener)=>listen('noscratch:select',listener),
 focusTab:(sessionId: string): Promise<Response>=>ipcRenderer.invoke('noscratch:focus-tab',sessionId),
 chooseDirectory:(): Promise<unknown>=>ipcRenderer.invoke('noscratch:directory'),
 chooseFiles:(): Promise<unknown>=>ipcRenderer.invoke('noscratch:files'),pathForFile:(file: File): string=>webUtils.getPathForFile(file),disconnect:(): Promise<unknown>=>ipcRenderer.invoke('noscratch:disconnect'),
 hide:(): Promise<unknown>=>ipcRenderer.invoke('noscratch:hide'),quit:(): Promise<unknown>=>ipcRenderer.invoke('noscratch:quit')
}));
