// Saving selected text as knowledge from the browser's context menu. The worker owns the menu
// and the save request; two self-contained functions run in the page (frame 0): one reads the
// selection with its line breaks and the site's workspace id, one shows the result at the
// bottom right. Neither may use anything outside its own body.
import { z } from 'zod';
import { KNOWLEDGE_TEXT_LIMIT, type KnowledgeDraft, type KnowledgeProvider } from '@slack-terminal/runtime/knowledge-contracts';
import type { Response } from '@slack-terminal/runtime/types';
import type {} from './content-script-globals.js';

export const KNOWLEDGE_MENU_ID = 'noscratch-knowledge-save';
export const KNOWLEDGE_DOCUMENT_PATTERNS = ['https://app.slack.com/*', 'https://www.chatwork.com/*', 'https://chatwork.com/*', 'https://mail.google.com/*', 'https://x.com/*', 'https://teams.live.com/*'];
const PROVIDERS: Readonly<Record<string, KnowledgeProvider>> = {
  'app.slack.com': 'slack', 'www.chatwork.com': 'chatwork', 'chatwork.com': 'chatwork',
  'mail.google.com': 'gmail', 'x.com': 'x', 'teams.live.com': 'teams',
};
export type KnowledgeMenuClick = { menuItemId: string | number; selectionText?: string; frameId?: number };
export type KnowledgeTab = { id?: number; url?: string; title?: string };
export type KnowledgeSelection = { text: string; workspaceId: string | null };
export type KnowledgeTone = 'success' | 'info' | 'error';
export type KnowledgeSaveCommand = { op: 'knowledge-save'; requestId: string; knowledge: KnowledgeDraft };
type MenuItem = { id: string; title: string; contexts: ['selection']; documentUrlPatterns: string[] };
export type KnowledgeCaptureDeps = {
  // Only this feature's own menu id is ever removed; other menus stay.
  menus: { update(id: string, props: Omit<MenuItem, 'id'>): Promise<void>; create(item: MenuItem): Promise<void> };
  request(command: KnowledgeSaveCommand): Promise<Response>;
  read(tabId: number): Promise<KnowledgeSelection | null>;
  notify(tabId: number, tone: KnowledgeTone, title: string, detail: string): Promise<void>;
  // Unexpected failures, by fixed code only (never an error message or page content).
  report(code: KnowledgeReportCode): void;
};
export type KnowledgeReportCode = 'KNOWLEDGE_MENU_FAILED' | 'KNOWLEDGE_MENU_UPDATE_FAILED' | 'KNOWLEDGE_SAVE_FAILED';
// Chrome's answer to updating a menu item that does not exist (it was never created, or dropped).
const MENU_MISSING = /^Cannot find menu item with id /;

// The draft from the menu alone: the provider from the page's https host, the menu's text
// (Chrome flattens its line breaks) and no workspace yet.
export function knowledgeDraft(info: KnowledgeMenuClick, tab: KnowledgeTab | undefined): KnowledgeDraft | null {
  if (info.menuItemId !== KNOWLEDGE_MENU_ID || !info.selectionText?.trim() || !tab?.url) return null;
  let url: URL;
  try { url = new URL(tab.url); } catch { return null; }
  const provider = PROVIDERS[url.hostname];
  if (url.protocol !== 'https:' || !provider) return null;
  return { provider, workspaceId: null, text: info.selectionText, sourceUrl: url.href.length <= 2048 ? url.href : url.origin + '/', sourceTitle: (tab.title ?? '').slice(0, 200) };
}

// The page's selection keeps line breaks; it is used only when it is the very text the menu
// was opened on (equal once all whitespace is removed), so another selection is never saved.
export function chooseKnowledgeText(menuText: string, pageText: string | null): string {
  if (!pageText) return menuText;
  const bare = (value: string) => value.replace(/\s+/g, '');
  return bare(pageText) === bare(menuText) ? pageText : menuText;
}

// Injected into frame 0 (isolated world, where the site's capture adapter lives).
export async function readKnowledgeSelection(): Promise<KnowledgeSelection> {
  const text = String(globalThis.getSelection?.() ?? '');
  const host = location.hostname;
  const adapter = host === 'app.slack.com' ? globalThis.slackReplyCapture
    : host === 'www.chatwork.com' || host === 'chatwork.com' ? globalThis.chatworkReplyCapture
    : host === 'mail.google.com' ? globalThis.gmailReplyCapture
    : host === 'x.com' ? globalThis.xReplyCapture
    : host === 'teams.live.com' ? globalThis.teamsReplyCapture
    : undefined;
  let workspaceId: string | null = null;
  try {
    const id = await adapter?.knowledgeWorkspace?.();
    workspaceId = typeof id === 'string' && /^[A-Z][A-Z0-9]{1,63}$/.test(id) ? id : null;
  } catch {
    workspaceId = null;
  }
  return { text, workspaceId };
}

// Injected into frame 0: one notice at a time, plain text only, gone after 4 seconds.
export function showKnowledgeToast(tone: KnowledgeTone, title: string, detail: string): void {
  const id = 'noscratch-knowledge-toast';
  document.getElementById(id)?.remove();
  const box = document.createElement('div');
  box.setAttribute('id', id);
  box.setAttribute('role', 'status');
  box.setAttribute('aria-live', 'polite');
  Object.assign(box.style, {
    position: 'fixed', right: '24px', bottom: '24px', zIndex: '2147483647', maxWidth: '360px',
    padding: '12px 16px', borderRadius: '10px', boxShadow: '0 6px 24px rgba(0,0,0,.18)',
    font: '13px/1.5 -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif',
    color: '#1d1d1f', background: tone === 'error' ? '#fff1f0' : '#ffffff',
    borderLeft: `4px solid ${tone === 'error' ? '#d92d20' : tone === 'info' ? '#6b7280' : '#12b76a'}`,
  });
  const heading = document.createElement('div');
  heading.textContent = title;
  Object.assign(heading.style, { fontWeight: '600' });
  const body = document.createElement('div');
  body.textContent = detail;
  Object.assign(body.style, { marginTop: '2px', whiteSpace: 'pre-wrap', wordBreak: 'break-word' });
  box.append(heading, body);
  document.body.append(box);
  setTimeout(() => box.remove(), 4000);
}

const Saved = z.looseObject({ ok: z.literal(true), value: z.looseObject({ created: z.boolean() }) });
const Refused = z.looseObject({ ok: z.literal(false), message: z.string().min(1).max(200) });
const firstLine = (text: string) => [...(text.split('\n').map(line => line.trim()).find(Boolean) ?? '')].slice(0, 40).join('');
const APP_REQUIRED = 'Noscratchアプリを起動してから、もう一度保存してください。';

export function createKnowledgeCapture({ menus, request, read, notify, report }: KnowledgeCaptureDeps) {
  const tell = async (tabId: number, tone: KnowledgeTone, title: string, detail: string) => {
    // A page that refuses scripts (or was closed) simply shows no notice.
    try { await notify(tabId, tone, title, detail); } catch {}
  };
  let installing: Promise<void> = Promise.resolve();
  return {
    // Installs may overlap (worker start, install/update, browser startup); they run one after
    // another and touch only this feature's own item, so it ends up exactly once. A failed
    // install rejects and does not block the next one.
    install(): Promise<void> {
      const run = installing.catch(() => {}).then(async () => {
        const props: Omit<MenuItem, 'id'> = { title: 'Noscratchのナレッジに保存', contexts: ['selection'], documentUrlPatterns: KNOWLEDGE_DOCUMENT_PATTERNS };
        // Update in place when Chrome kept the item (no moment without a menu); create it otherwise.
        try { await menus.update(KNOWLEDGE_MENU_ID, props); return; }
        catch (error) {
          // A missing item is expected (first install, or Chrome dropped it). Anything else is
          // reported; the create that follows then fails as a duplicate if the item is there.
          if (!(error instanceof Error && MENU_MISSING.test(error.message))) report('KNOWLEDGE_MENU_UPDATE_FAILED');
        }
        await menus.create({ id: KNOWLEDGE_MENU_ID, ...props });
      });
      installing = run;
      return run;
    },
    async clicked(info: KnowledgeMenuClick, tab: KnowledgeTab | undefined): Promise<void> {
      const draft = knowledgeDraft(info, tab);
      const tabId = tab?.id;
      if (!draft || tabId === undefined) return;
      let page: KnowledgeSelection | null = null;
      try { page = await read(tabId); } catch { page = null; }
      // A selection inside a frame cannot be read from frame 0; keep the menu's own text.
      const text = (info.frameId ?? 0) === 0 ? chooseKnowledgeText(draft.text, page?.text ?? null) : draft.text;
      const knowledge: KnowledgeDraft = { ...draft, text, workspaceId: page?.workspaceId ?? null };
      if (text.length > KNOWLEDGE_TEXT_LIMIT) {
        await tell(tabId, 'error', '保存できませんでした', `選択が長すぎます。${KNOWLEDGE_TEXT_LIMIT}字以内で選んでください。`);
        return;
      }
      let response: Response;
      try { response = await request({ op: 'knowledge-save', requestId: crypto.randomUUID(), knowledge }); }
      catch {
        await tell(tabId, 'error', '保存できませんでした', APP_REQUIRED);
        return;
      }
      const saved = Saved.safeParse(response);
      if (saved.success) {
        const title = !saved.data.value.created ? '保存済みのナレッジです'
          : knowledge.workspaceId ? 'ナレッジに保存しました'
          : '保存しました（返信中の LLM からは使えません。CLI から読めます）';
        await tell(tabId, saved.data.value.created ? 'success' : 'info', title, firstLine(text));
        return;
      }
      const refused = Refused.safeParse(response);
      await tell(tabId, 'error', '保存できませんでした', refused.success ? refused.data.message : 'ナレッジを保存できませんでした。');
    },
  };
}

// chrome.scripting serializes the injected function and runs it in the tab's top frame.
export type KnowledgeScripting = {
  executeScript<Args extends string[], Result>(injection: { target: { tabId: number; frameIds: number[] }; func: (...args: Args) => Result; args?: Args }): Promise<{ result?: Awaited<Result> }[]>;
};
const PageSelection = z.strictObject({ text: z.string(), workspaceId: z.string().regex(/^[A-Z][A-Z0-9]{1,63}$/).nullable() });
export function knowledgeScripting(scripting: KnowledgeScripting): Pick<KnowledgeCaptureDeps, 'read' | 'notify'> {
  return {
    async read(tabId) {
      const [frame] = await scripting.executeScript({ target: { tabId, frameIds: [0] }, func: readKnowledgeSelection });
      const parsed = PageSelection.safeParse(frame?.result);
      return parsed.success ? parsed.data : null;
    },
    async notify(tabId, tone, title, detail) {
      await scripting.executeScript<[KnowledgeTone, string, string], void>({ target: { tabId, frameIds: [0] }, func: showKnowledgeToast, args: [tone, title, detail] });
    },
  };
}

// Wires the menu into the worker's lifecycle. Called synchronously at the worker's top level so
// a woken worker receives clicks; installs on every worker start, on install/update and on
// browser startup, so a dropped menu or a failed create is repaired by the next of them.
type LifecycleEvent<Listener> = { addListener(listener: Listener): void };
export type KnowledgeMenuEvents = {
  onInstalled: LifecycleEvent<() => void>;
  onStartup: LifecycleEvent<() => void>;
  onClicked: LifecycleEvent<(info: KnowledgeMenuClick, tab?: KnowledgeTab) => void>;
};
export function registerKnowledgeMenu(events: KnowledgeMenuEvents, capture: { install(): Promise<void>; clicked(info: KnowledgeMenuClick, tab: KnowledgeTab | undefined): Promise<void> }, report: KnowledgeCaptureDeps['report']): void {
  // A failed install is reported and retried by the next lifecycle event or worker start.
  const install = () => { void capture.install().catch(() => report('KNOWLEDGE_MENU_FAILED')); };
  // clicked() handles every expected condition on the page itself; anything left is unexpected.
  events.onClicked.addListener((info, tab) => { void capture.clicked(info, tab).catch(() => report('KNOWLEDGE_SAVE_FAILED')); });
  events.onInstalled.addListener(install);
  events.onStartup.addListener(install);
  install();
}
