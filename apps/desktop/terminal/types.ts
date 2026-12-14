import type { Command, Response, ServerEvent } from "@slack-terminal/runtime/types";
export type { BoundTarget, ReplyBinding, Activity, Session, Target, Command, Snapshot, Response, TerminalEvent, ServerEvent, ManagementEvent, ReplyMeta, PendingSend, AttachmentView, Llm } from "@slack-terminal/runtime/types";
export type Identity = { appId: string; clientId: string; cwd: string };
export type ServiceState = { state: string; identity?: Identity };
export interface Transport {
  identity: Identity;
  request(command: Command): Promise<Response>;
  subscribe(listener: (event: ServerEvent) => void): () => void;
  onState(listener: (state: string) => void): () => void;
  close(): void;
}
export interface NativeUpdateState {
 state: "unavailable"|"unchecked"|"checking"|"current"|"available"|"downloading"|"downloaded"|"deferred"|"installing"|"error";
 errorReportingConfigured?:boolean; canInstall:boolean; appVersion:string; version:string|null; percent:number; code:string|null; storeUrl:string|null; runtimeState?:string; runtimeVersion?:string|null; pendingRuntimeVersion?:string|null; runtimeCode?:string|null;
}
export interface LocalBridge {
  reportError?(code:"RENDERER_ERROR"|"UNHANDLED_REJECTION"):Promise<void>;
  updateStatus?(): Promise<NativeUpdateState>;
  updateAction?(action: "check"|"download"|"install"):Promise<void>;
  onUpdateState?(listener:(state:NativeUpdateState)=>void):()=>void;
  installExtension?():Promise<void>;
  initialize(): Promise<Identity>;
  request(command: Command): Promise<Response>;
  subscribe(listener: (event: ServerEvent) => void): () => void;
  onState(listener: (state: ServiceState) => void): () => void;
  // Main asks the renderer to select a reply session it just brought forward.
  onSelect?(listener: (sessionId: string) => void): () => void;
  focusTab?(sessionId: string): Promise<Response>;
  chooseDirectory(): Promise<string | null>;
  // Files to attach to a waiting send: the open panel, and the path of a dropped file.
  chooseFiles?(): Promise<string[]>;
  pathForFile?(file: File): string;
  disconnect(): Promise<void>;
  hide(): Promise<void>;
  quit(): Promise<void>;
}
declare global {
  interface Window {
    noscratch?: LocalBridge;
  }
}
