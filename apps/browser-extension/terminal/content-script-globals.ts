// Types shared by the classic content scripts. Manifest order makes each
// script's global visible to the scripts after it in the same isolated world;
// the scripts import this module with `import type` only so every bundle stays
// an import-free IIFE.
export type CapturedMessage = { ts: string; author: string; text: string };
export type ReplyMode = 'reply' | 'quote' | 'post';
// One reply button per mode; `badge` names the mode in the card header.
export type Cta = { mode: ReplyMode; label: string; badge: string };
export type ReplyTarget = { provider: 'slack' | 'chatwork' | 'gmail' | 'x' | 'teams'; workspaceId: string; channelId: string; threadTs: string; messageTs: string };
export type ThreadReadTarget = { workspaceId: string; channelId: string; messageTs: string; threadTs: string };
export type FetchThread = (target: ThreadReadTarget) => Promise<unknown>;
export type ReplyCaptureAdapter = {
  rows: string;
  read: (row: Element) => CapturedMessage | null;
  capture: (row: Element, stillCurrent: () => boolean, fetchThread?: FetchThread, mode?: ReplyMode) => Promise<unknown>;
  selection?: (row: Element) => unknown;
  // The page's workspace id for saving knowledge (the same id replies bind to), or null.
  knowledgeWorkspace?: () => Promise<string | null>;
};
export type InlineReplyAdapter = ReplyCaptureAdapter & {
  identity: (row: Element, mode?: ReplyMode) => ReplyTarget | null;
  anchor: (row: Element) => Element;
  // Optional: several mode buttons (X), where to put them, and a hook that
  // marks page containers before rows are queried.
  ctas?: (row: Element) => readonly Cta[];
  ctaHost?: (row: Element) => Element;
  prepareRows?: () => void;
  // Called when identities change without a page mutation (X account hash ready).
  subscribe?: (listener: () => void) => () => void;
};
export type ExtensionMessage = { readonly type: string; readonly [field: string]: unknown };
export type SendMessage = (message: ExtensionMessage) => Promise<unknown>;
export type CapturingState = { status: 'capturing'; id: string; issuedAt: number; message: string };
export type PreparedReply = { status: 'ready'; id: string; issuedAt: number; captureId: string; context: unknown };
export type PrepareReplyInput = {
  adapter: ReplyCaptureAdapter;
  row: Element;
  current: () => boolean;
  send: SendMessage;
  onState: (state: CapturingState) => void;
  requestId: string;
  issuedAt: number;
  mode?: ReplyMode;
};
export type ReplyPreparation = { prepareReply: (input: PrepareReplyInput) => Promise<PreparedReply> };
export type InlinePanelDependencies = {
  adapter: () => InlineReplyAdapter | undefined;
  send: SendMessage;
};
export type CaptureState = { status: 'idle' } | CapturingState | PreparedReply | { status: 'error'; id: string; message: string };
export type InlinePanelController = {
  start: () => Promise<void>;
  reconcile: () => Promise<void>;
  handleMessage: (message: unknown) => { ok: boolean };
  captureState: () => CaptureState;
  cardStates: () => { panelId: string; key: string; view: string; capture: CaptureState['status'] }[];
  dispose: () => void;
};
export type InlinePanels = { create: (dependencies: InlinePanelDependencies) => InlinePanelController };

declare global {
  var slackReplyCapture: InlineReplyAdapter | undefined;
  var chatworkReplyCapture: InlineReplyAdapter | undefined;
  var gmailReplyCapture: InlineReplyAdapter | undefined;
  var xReplyCapture: InlineReplyAdapter | undefined;
  var teamsReplyCapture: InlineReplyAdapter | undefined;
  var noscratchReplyPreparation: ReplyPreparation | undefined;
  var noscratchInlinePanels: InlinePanels | undefined;
}
