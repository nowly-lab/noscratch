import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { z } from 'zod';
import { callable, loadModule, shape } from './helpers/typed-loaders-a.cjs';

const Module = z.object({
  KNOWLEDGE_MENU_ID: z.string(),
  KNOWLEDGE_DOCUMENT_PATTERNS: z.array(z.string()),
  knowledgeDraft: callable,
  chooseKnowledgeText: callable,
  readKnowledgeSelection: callable,
  showKnowledgeToast: callable,
  createKnowledgeCapture: callable,
  knowledgeScripting: callable,
  registerKnowledgeMenu: callable,
});
function load() {
  const file = path.resolve(__dirname, '../../browser-extension/terminal/knowledge-capture.ts');
  const exports = loadModule(file, { esModuleInterop: true });
  const names = ['KNOWLEDGE_MENU_ID', 'KNOWLEDGE_DOCUMENT_PATTERNS', 'knowledgeDraft', 'chooseKnowledgeText', 'readKnowledgeSelection', 'showKnowledgeToast', 'createKnowledgeCapture', 'knowledgeScripting', 'registerKnowledgeMenu'] as const;
  // Constants and functions alike are checked by the Module schema.
  return shape(Module, Object.fromEntries(names.map(name => [name, exports[name]])));
}
const Capture = z.object({ install: callable, clicked: callable });
const Draft = z.strictObject({ provider: z.string(), workspaceId: z.string().nullable(), text: z.string(), sourceUrl: z.string(), sourceTitle: z.string() });
const Command = z.looseObject({ op: z.literal('knowledge-save'), requestId: z.string().min(1), knowledge: Draft });
const Toast = z.tuple([z.number(), z.enum(['success', 'info', 'error']), z.string(), z.string()]);
const slackTab = { id: 7, url: 'https://app.slack.com/client/T000AAA/C000', title: 'general - Fixture - Slack' };

// Chrome's own rules for the fake menu registry: ids are unique, updating a missing id fails.
// `gaps` counts moments when this feature's item was absent after it first existed.
function menuRegistry(initial: Record<string, object> = {}, failCreates = 0, updateError: string | null = null) {
  const items = new Map<string, object>(Object.entries(initial));
  const ops: string[] = [];
  let left = failCreates;
  const tick = () => new Promise<void>(resolve => setTimeout(resolve, 1));
  const menus = {
    update: async (id: string, props: object) => { ops.push('update'); await tick(); if (updateError) throw Error(updateError); if (!items.has(id)) throw Error(`Cannot find menu item with id ${id}`); items.set(id, { id, ...props }); },
    create: async (item: { id: string }) => { ops.push('create'); await tick(); if (left > 0) { left--; throw Error('MENU_CREATE_FAILED'); } if (items.has(item.id)) throw Error(`Cannot create item with duplicate id ${item.id}`); items.set(item.id, item); },
  };
  return { items, menus, ops };
}
function captureWith(m: ReturnType<typeof load>, menus: object, reports: string[] = []) {
  return Capture.parse(m.createKnowledgeCapture({ menus, request: async () => ({ ok: true, value: null }), read: async () => null, notify: async () => {}, report: (code: string) => { reports.push(code); } }));
}
const menuItem = (m: ReturnType<typeof load>) => ({ id: m.KNOWLEDGE_MENU_ID, title: 'Noscratchのナレッジに保存', contexts: ['selection'], documentUrlPatterns: m.KNOWLEDGE_DOCUMENT_PATTERNS });

test('the menu appears only for selected text on the five supported sites', async () => {
  const m = load(), r = menuRegistry();
  await captureWith(m, r.menus).install();
  assert.deepEqual([...r.items.values()], [menuItem(m)]);
  assert.deepEqual([...m.KNOWLEDGE_DOCUMENT_PATTERNS].sort(), ['https://app.slack.com/*', 'https://chatwork.com/*', 'https://mail.google.com/*', 'https://teams.live.com/*', 'https://www.chatwork.com/*', 'https://x.com/*']);
});

test('installing touches only its own menu id and never removes anything', async () => {
  const m = load(), other = { id: 'another-feature', title: 'ほかの機能', contexts: ['page'] };
  const r = menuRegistry({ 'another-feature': other });
  let removed = 0;
  const capture = captureWith(m, { ...r.menus, remove: async () => { removed++; }, removeAll: async () => { removed++; r.items.clear(); } });
  await capture.install();
  await capture.install();
  assert.equal(removed, 0);
  assert.deepEqual(r.items.get('another-feature'), other);
  assert.deepEqual([...r.items.keys()].sort(), ['another-feature', m.KNOWLEDGE_MENU_ID].sort());
});

test('overlapping installs and a reinstall over the kept menu leave exactly one menu, never absent', async () => {
  const m = load(), r = menuRegistry();
  const capture = captureWith(m, r.menus);
  await Promise.all([capture.install(), capture.install(), capture.install()]);
  assert.deepEqual([...r.items.keys()], [m.KNOWLEDGE_MENU_ID]);
  assert.equal(r.ops.filter(op => op === 'create').length, 1, 'later installs update the existing item');
  // A restarted worker installs over the menu Chrome kept: updated in place, never removed.
  const before = r.ops.length;
  await captureWith(m, r.menus).install();
  assert.deepEqual(r.ops.slice(before), ['update']);
  assert.deepEqual([...r.items.values()], [menuItem(m)]);
});

test('lifecycle: worker start, install/update, browser startup and a later wake all register the menu; failures retry', async () => {
  const m = load();
  type Listener = (...args: object[]) => void;
  const events = () => {
    const listeners: Record<string, Listener[]> = { onInstalled: [], onStartup: [], onClicked: [] };
    const event = (name: string) => ({ addListener: (listener: Listener) => { listeners[name]?.push(listener); } });
    return { chrome: { onInstalled: event('onInstalled'), onStartup: event('onStartup'), onClicked: event('onClicked') }, listeners };
  };
  const settle = () => new Promise(resolve => setTimeout(resolve, 30));
  // First worker start: the first create fails (as chrome.runtime.lastError would report).
  const r = menuRegistry({}, 1);
  const clicks: unknown[] = [];
  const first = events();
  const reports: string[] = [];
  const capture = captureWith(m, r.menus, reports);
  const report = (code: string) => { reports.push(code); };
  m.registerKnowledgeMenu(first.chrome, { install: capture.install, clicked: async (...args: unknown[]) => { clicks.push(args); if (clicks.length === 2) throw Error('/Users/someone/secret'); } }, report);
  assert.equal(first.listeners.onClicked?.length, 1, 'onClicked is registered synchronously at worker start');
  await settle();
  assert.equal(r.items.size, 0, 'the failed create left no menu');
  assert.deepEqual(reports, ['KNOWLEDGE_MENU_FAILED'], 'a failed install is reported once, by code only');
  // onInstalled (install or update) retries and registers it.
  for (const listener of first.listeners.onInstalled ?? []) listener({ reason: 'update' });
  await settle();
  assert.deepEqual([...r.items.keys()], [m.KNOWLEDGE_MENU_ID]);
  // Browser startup on a profile: still exactly one.
  for (const listener of first.listeners.onStartup ?? []) listener();
  await settle();
  assert.deepEqual([...r.items.keys()], [m.KNOWLEDGE_MENU_ID]);
  // A click is delivered through onClicked.
  for (const listener of first.listeners.onClicked ?? []) listener({ menuItemId: m.KNOWLEDGE_MENU_ID }, { id: 7 });
  assert.equal(clicks.length, 1);
  assert.deepEqual(reports, ['KNOWLEDGE_MENU_FAILED'], 'the retries succeeded without new reports');
  // An unexpected failure inside a click is reported by code, never with its message.
  for (const listener of first.listeners.onClicked ?? []) listener({ menuItemId: m.KNOWLEDGE_MENU_ID }, { id: 7 });
  await settle();
  assert.deepEqual(reports, ['KNOWLEDGE_MENU_FAILED', 'KNOWLEDGE_SAVE_FAILED']);
  // The worker stops and wakes later (a new worker, menus kept by Chrome): update in place.
  const before = r.ops.length;
  const woken = events();
  m.registerKnowledgeMenu(woken.chrome, captureWith(m, r.menus, reports), report);
  await settle();
  assert.deepEqual(r.ops.slice(before), ['update']);
  assert.equal(woken.listeners.onClicked?.length, 1);
  // A wake after Chrome dropped the menu re-creates it.
  r.items.clear();
  m.registerKnowledgeMenu(events().chrome, captureWith(m, r.menus, reports), report);
  await settle();
  assert.deepEqual([...r.items.keys()], [m.KNOWLEDGE_MENU_ID]);
  assert.deepEqual(reports, ['KNOWLEDGE_MENU_FAILED', 'KNOWLEDGE_SAVE_FAILED'], 'a missing menu on wake is expected: re-created silently');
});

test('an unexpected update failure is reported and never hidden behind a create', async () => {
  const m = load();
  // The item exists but update fails for another reason: the create that follows fails as a duplicate,
  // so the install fails and both are reported.
  const kept = menuRegistry({}, 0, 'Extension context invalidated');
  kept.items.set('noscratch-knowledge-save', { id: 'noscratch-knowledge-save' });
  const reports: string[] = [];
  await assert.rejects(Promise.resolve(captureWith(m, kept.menus, reports).install()), /duplicate id/);
  assert.deepEqual(kept.ops, ['update', 'create']);
  assert.deepEqual(reports, ['KNOWLEDGE_MENU_UPDATE_FAILED']);
  // The item is really missing but update failed with an unknown message: reported, and the menu is still created.
  const missing = menuRegistry({}, 0, 'unexpected');
  const second: string[] = [];
  await captureWith(m, missing.menus, second).install();
  assert.deepEqual([...missing.items.keys()], [m.KNOWLEDGE_MENU_ID]);
  assert.deepEqual(second, ['KNOWLEDGE_MENU_UPDATE_FAILED']);
  // The expected "missing" answer is not reported.
  const fresh = menuRegistry();
  const none: string[] = [];
  await captureWith(m, fresh.menus, none).install();
  assert.deepEqual(none, []);
});

test('knowledgeDraft names the provider from the page and refuses other pages', () => {
  const m = load();
  const info = { menuItemId: m.KNOWLEDGE_MENU_ID, selectionText: '本文', frameId: 0 };
  const cases: [string, string | null][] = [
    ['https://app.slack.com/client/T1/C1', 'slack'], ['https://www.chatwork.com/#!rid123', 'chatwork'], ['https://chatwork.com/#!rid123', 'chatwork'],
    ['https://mail.google.com/mail/u/0/#inbox/abc', 'gmail'], ['https://x.com/home', 'x'], ['https://teams.live.com/v2/', 'teams'],
    ['https://example.com/', null], ['http://app.slack.com/client/T1', null], ['https://app.slack.com.evil.example/', null],
  ];
  for (const [url, provider] of cases) {
    const draft = m.knowledgeDraft(info, { ...slackTab, url });
    assert.equal(draft === null ? null : Draft.parse(draft).provider, provider, url);
  }
  assert.equal(m.knowledgeDraft({ ...info, menuItemId: 'other' }, slackTab), null);
  assert.equal(m.knowledgeDraft({ ...info, selectionText: '   ' }, slackTab), null);
  assert.equal(Draft.parse(m.knowledgeDraft(info, { ...slackTab, title: 'x'.repeat(300) })).sourceTitle.length, 200);
});

test('chooseKnowledgeText keeps the page selection with its line breaks only when it is the same text as the menu', () => {
  const m = load();
  assert.equal(m.chooseKnowledgeText('手順 1. 確認 2. 送信', '手順\n1. 確認\n2. 送信'), '手順\n1. 確認\n2. 送信');
  assert.equal(m.chooseKnowledgeText('手順 1. 確認', '別の選択'), '手順 1. 確認');
  assert.equal(m.chooseKnowledgeText('手順', ''), '手順');
  assert.equal(m.chooseKnowledgeText('手順', null), '手順');
});

test('readKnowledgeSelection reads the page selection and the site adapter workspace', async () => {
  const m = load();
  const scope = globalThis as unknown as Record<string, unknown>;
  const saved = { getSelection: scope.getSelection, location: Object.getOwnPropertyDescriptor(globalThis, 'location'), slackReplyCapture: scope.slackReplyCapture };
  try {
    Object.defineProperty(globalThis, 'location', { value: { hostname: 'app.slack.com' }, configurable: true });
    scope.getSelection = () => ({ toString: () => '一行目\n二行目' });
    scope.slackReplyCapture = { knowledgeWorkspace: async () => 'T000AAA' };
    assert.deepEqual(await m.readKnowledgeSelection(), { text: '一行目\n二行目', workspaceId: 'T000AAA' });
    scope.slackReplyCapture = { knowledgeWorkspace: async () => { throw Error('not ready'); } };
    assert.deepEqual(await m.readKnowledgeSelection(), { text: '一行目\n二行目', workspaceId: null });
    scope.slackReplyCapture = {};
    assert.deepEqual(await m.readKnowledgeSelection(), { text: '一行目\n二行目', workspaceId: null });
  } finally {
    scope.getSelection = saved.getSelection;
    scope.slackReplyCapture = saved.slackReplyCapture;
    if (saved.location) Object.defineProperty(globalThis, 'location', saved.location); else delete scope.location;
  }
});

function harness(m: ReturnType<typeof load>, options: { response?: unknown; fail?: boolean; page?: { text: string; workspaceId: string | null } | null } = {}) {
  const requests: unknown[] = [], toasts: unknown[] = [], reads: unknown[] = [], reports: string[] = [];
  const capture = Capture.parse(m.createKnowledgeCapture({
    menus: { removeAll: async () => {}, create: () => {} },
    request: async (command: unknown) => { requests.push(command); if (options.fail) throw Error('ECONNREFUSED /Users/someone/secret'); return options.response ?? { ok: true, value: { knowledge: { id: 'k' }, created: true } }; },
    read: async (tabId: number) => { reads.push(tabId); return options.page === undefined ? { text: '一行目\n二行目', workspaceId: 'T000AAA' } : options.page; },
    notify: async (...args: unknown[]) => { toasts.push(Toast.parse(args)); },
    report: (code: string) => { reports.push(code); },
  }));
  return { capture, requests, toasts, reads, reports };
}
const click = (m: ReturnType<typeof load>, selectionText = '一行目 二行目', frameId = 0) => ({ menuItemId: m.KNOWLEDGE_MENU_ID, selectionText, frameId });

test('a click saves the page text with its line breaks and the workspace, then says so on the page', async () => {
  const m = load(), h = harness(m);
  await h.capture.clicked(click(m), slackTab);
  const sent = Command.parse(h.requests[0]);
  assert.deepEqual(sent.knowledge, { provider: 'slack', workspaceId: 'T000AAA', text: '一行目\n二行目', sourceUrl: slackTab.url, sourceTitle: slackTab.title });
  assert.deepEqual(h.toasts, [[7, 'success', 'ナレッジに保存しました', '一行目']]);
});

test('a selection inside a frame keeps the menu text but still records the workspace', async () => {
  const m = load(), h = harness(m);
  await h.capture.clicked(click(m, 'フレーム内の選択', 3), slackTab);
  const sent = Command.parse(h.requests[0]);
  assert.equal(sent.knowledge.text, 'フレーム内の選択');
  assert.equal(sent.knowledge.workspaceId, 'T000AAA');
});

test('the notice says when the text was saved before, and when replies cannot use it', async () => {
  const m = load();
  const again = harness(m, { response: { ok: true, value: { knowledge: { id: 'k' }, created: false } } });
  await again.capture.clicked(click(m), slackTab);
  assert.deepEqual(again.toasts, [[7, 'info', '保存済みのナレッジです', '一行目']]);
  const none = harness(m, { page: { text: '一行目\n二行目', workspaceId: null } });
  await none.capture.clicked(click(m), slackTab);
  assert.equal(Command.parse(none.requests[0]).knowledge.workspaceId, null);
  assert.deepEqual(none.toasts, [[7, 'success', '保存しました（返信中の LLM からは使えません。CLI から読めます）', '一行目']]);
  const unreadable = harness(m, { page: null });
  await unreadable.capture.clicked(click(m), slackTab);
  assert.deepEqual(Command.parse(unreadable.requests[0]).knowledge, { provider: 'slack', workspaceId: null, text: '一行目 二行目', sourceUrl: slackTab.url, sourceTitle: slackTab.title });
});

test('failures show a fixed reason and never the underlying error', async () => {
  const m = load();
  const offline = harness(m, { fail: true });
  await offline.capture.clicked(click(m), slackTab);
  assert.deepEqual(offline.toasts, [[7, 'error', '保存できませんでした', 'Noscratchアプリを起動してから、もう一度保存してください。']]);
  const refused = harness(m, { response: { ok: false, code: 'KNOWLEDGE_BUSY', message: 'ほかの保存が終わるのを待てませんでした。もう一度保存してください。' } });
  await refused.capture.clicked(click(m), slackTab);
  assert.deepEqual(refused.toasts, [[7, 'error', '保存できませんでした', 'ほかの保存が終わるのを待てませんでした。もう一度保存してください。']]);
  const long = harness(m, { page: { text: 'あ'.repeat(32001), workspaceId: 'T000AAA' } });
  await long.capture.clicked(click(m, 'あ'.repeat(32001)), slackTab);
  assert.equal(long.requests.length, 0);
  assert.deepEqual(long.toasts, [[7, 'error', '保存できませんでした', '選択が長すぎます。32000字以内で選んでください。']]);
  for (const t of [offline, refused, long]) assert.equal(JSON.stringify(t.toasts).includes('/Users/'), false);
  for (const t of [offline, refused, long]) assert.deepEqual(t.reports, [], 'expected conditions are shown on the page, not reported');
});

test('clicks on other pages, other menus or without a tab do nothing', async () => {
  const m = load(), h = harness(m);
  await h.capture.clicked(click(m), { ...slackTab, url: 'https://example.com/' });
  await h.capture.clicked({ ...click(m), menuItemId: 'other' }, slackTab);
  await h.capture.clicked(click(m), undefined);
  assert.deepEqual([h.requests.length, h.toasts.length, h.reads.length], [0, 0, 0]);
});

test('showKnowledgeToast shows plain text at the bottom right and removes it after 4 seconds', () => {
  const m = load();
  const scope = globalThis as unknown as Record<string, unknown>;
  const saved = { document: scope.document, setTimeout: scope.setTimeout };
  type Node = { tag: string; text: string; attributes: Record<string, string>; style: Record<string, string>; children: Node[]; removed: boolean };
  const make = (tag: string): Node & { setAttribute(k: string, v: string): void; append(...nodes: Node[]): void; remove(): void; textContent: string } => {
    const attributes: Record<string, string> = {}, style: Record<string, string> = {}, children: Node[] = [];
    const node = { tag, text: '', attributes, style, children, removed: false,
      setAttribute(k: string, v: string) { node.attributes[k] = v; }, append(...nodes: Node[]) { node.children.push(...nodes); }, remove() { node.removed = true; },
      set textContent(v: string) { node.text = v; }, get textContent() { return node.text; } };
    return node;
  };
  const body = make('body');
  const timers: [() => void, number][] = [];
  try {
    scope.document = { createElement: make, body, getElementById: () => null };
    scope.setTimeout = (fn: () => void, ms: number) => { timers.push([fn, ms]); return 0; };
    m.showKnowledgeToast('error', '保存できませんでした', '<img src=x onerror=alert(1)>');
    const [toast] = body.children;
    assert.ok(toast);
    assert.equal(toast.attributes.role, 'status');
    assert.equal(toast.style.position, 'fixed');
    assert.equal(toast.style.right !== undefined && toast.style.bottom !== undefined, true);
    assert.deepEqual(toast.children.map(c => c.text), ['保存できませんでした', '<img src=x onerror=alert(1)>']);
    assert.equal(timers[0]?.[1], 4000);
    timers[0]?.[0]();
    assert.equal(toast.removed, true);
  } finally {
    scope.document = saved.document;
    scope.setTimeout = saved.setTimeout;
  }
});

test('knowledgeScripting runs the page functions in frame 0 only and validates what the page returns', async () => {
  const m = load();
  const calls: unknown[] = [];
  let result: unknown = { text: '本文', workspaceId: 'T000AAA' };
  const scripting = { executeScript: async (injection: { target: unknown; func: unknown; args?: unknown[] }) => { calls.push([injection.target, injection.func, injection.args ?? []]); return [{ result }]; } };
  const io = z.object({ read: callable, notify: callable }).parse(m.knowledgeScripting(scripting));
  assert.deepEqual(await io.read(7), { text: '本文', workspaceId: 'T000AAA' });
  assert.deepEqual(calls[0], [{ tabId: 7, frameIds: [0] }, m.readKnowledgeSelection, []]);
  for (const bad of [null, { text: 1, workspaceId: null }, { text: '本文', workspaceId: 'lower' }, { text: '本文', workspaceId: null, extra: 1 }]) {
    result = bad;
    assert.equal(await io.read(7), null, JSON.stringify(bad));
  }
  await io.notify(7, 'success', 'ナレッジに保存しました', '本文');
  assert.deepEqual(calls.at(-1), [{ tabId: 7, frameIds: [0] }, m.showKnowledgeToast, ['success', 'ナレッジに保存しました', '本文']]);
});
