import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createReplySessionStore, restoreReplies, savedReplies, type SavedReply } from '../src/reply-sessions.cjs';
import { createReplyDirectory } from '../src/reply-directory.cjs';
import type { BindingInput } from '../src/sessions.cjs';
import type { ManagementEvent } from '../src/types.cjs';
import { defaultPreferences } from '../src/reply-preferences.cjs';

const reply = (text: string): SavedReply => ({
  sessionId: randomUUID(), title: 'Claude Code · Acme', cwd: '/tmp', llm: 'claude', roles: defaultPreferences().roles.filter(r => r.selected),
  conversationId: randomUUID(), tabId: 7, principal: randomUUID(),
  target: { provider: 'slack', connectionId: 'c', workspaceId: 'T1', accountId: 'U1', conversationId: 'C1', threadId: '1.1', messageId: '1.1' },
  meta: { provider: 'slack', workspaceName: 'Acme', conversationLabel: 'Acme', startedAt: 1 },
  pending: { sendId: randomUUID(), provider: 'slack', toolName: 'slack__send_message', text, createdAt: 1, attempt: 0, files: [] },
});
const profile = () => fs.mkdtempSync(path.join(os.tmpdir(), 'reply-store-'));

const custom = (n: number) => ({ id: `custom_${'a'.repeat(8)}-${n}`, title: 'ロール' + n, description: '説'.repeat(1200), selected: true, custom: true });

test('24 replies at their largest, each with a long Japanese waiting send, all come back exactly', () => {
  const dir = profile();
  try {
    const errors: string[] = [];
    const store = createReplySessionStore({ profile: dir, onError: code => errors.push(code) });
    const replies = Array.from({ length: 24 }, (_, i) => ({ ...reply('あ'.repeat(40000)), roles: Array.from({ length: 13 }, (_, n) => custom(i * 100 + n)) }));
    assert.equal(store.save(replies), true);
    assert.ok(fs.statSync(path.join(dir, 'reply-sessions.json')).size > 1024 * 1024, 'larger than the generic private-file limit');
    assert.deepEqual(createReplySessionStore({ profile: dir }).load(), replies, 'every reply and every waiting send');
    assert.equal(store.save(replies.slice(1)), true);
    assert.equal(createReplySessionStore({ profile: dir }).load().length, 23);
    assert.deepEqual(errors, []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an unreadable file is replaced, and its content is never logged', () => {
  const dir = profile();
  try {
    const file = path.join(dir, 'reply-sessions.json');
    fs.writeFileSync(file, '{"version":1,"replies":[{"秘密の本文"', { mode: 0o600 });
    const errors: string[] = [];
    const store = createReplySessionStore({ profile: dir, onError: code => errors.push(code) });
    assert.deepEqual(store.load(), []);
    assert.equal(store.save([reply('短い')]), true);
    assert.equal(createReplySessionStore({ profile: dir }).load().length, 1);
    assert.deepEqual(errors, ['UNREADABLE']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a reply that no longer fits the saved shape is left out, and the save reports it incomplete', () => {
  const dir = profile();
  try {
    const store = createReplySessionStore({ profile: dir, onError: () => {} });
    const bad = { ...reply('x'), conversationId: '' };
    assert.equal(store.save([bad, reply('ok')]), false);
    assert.equal(store.save([bad, reply('ok')]), false, 'still incomplete when nothing changed');
    assert.equal(store.load().length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a link or folder in the file\'s place is refused, never deleted or followed', () => {
  const dir = profile();
  try {
    const file = path.join(dir, 'reply-sessions.json'), elsewhere = path.join(dir, 'elsewhere.txt');
    fs.writeFileSync(elsewhere, 'keep');
    fs.symlinkSync(elsewhere, file);
    const errors: string[] = [];
    const store = createReplySessionStore({ profile: dir, onError: code => errors.push(code) });
    assert.equal(store.save([reply('x')]), false);
    assert.ok(fs.lstatSync(file).isSymbolicLink());
    assert.equal(fs.readFileSync(elsewhere, 'utf8'), 'keep');
    fs.unlinkSync(file);
    fs.mkdirSync(file);
    assert.equal(store.save([reply('x')]), false);
    assert.ok(fs.statSync(file).isDirectory());
    assert.deepEqual(errors, ['WRITE_FAILED', 'WRITE_FAILED']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a knowledge reply keeps its source and purpose across a restart', async () => {
  const dir = profile();
  try {
    const knowledge = { sourceUrl: 'https://app.slack.com/client/T1/C1', sourceTitle: 'general - Slack' };
    const base = reply('x');
    const [saved] = savedReplies({
      restorable: [{ sessionId: base.sessionId, title: 'ナレッジ · Acme', cwd: base.cwd, llm: base.llm, roles: base.roles, conversationId: base.conversationId, target: base.target, tabId: base.tabId, principal: base.principal, knowledge }],
      metas: [{ sessionId: base.sessionId, generation: 'g', provider: 'slack', workspaceName: 'Acme', conversationLabel: 'Acme', llm: 'claude', startedAt: 1, purpose: 'knowledge' }],
      pending: () => null,
    });
    const store = createReplySessionStore({ profile: dir, onError: () => {} });
    assert.equal(store.save([saved]), true);
    const [loaded] = createReplySessionStore({ profile: dir }).load();
    assert.deepEqual(loaded.knowledge, knowledge);
    assert.equal(loaded.meta.purpose, 'knowledge');
    const bindings: BindingInput[] = [], events: ManagementEvent[] = [];
    const directory = createReplyDirectory();
    const restored = await restoreReplies({
      saved: [loaded], directory, now: () => 5,
      bindings: { registerCapture: () => 'ref' }, pending: { restore: () => assert.fail('no waiting save') },
      manager: {
        appId: 'app',
        async createReplySession(_client, _command, binding) { bindings.push(binding); return { ok: true, value: { id: loaded.sessionId, generation: 'g2', title: '', cwd: '/tmp', state: 'running', exitCode: null, controller: null, cols: 1, rows: 1, sequence: 0 } }; },
        publish: event => { events.push(event); },
      },
    });
    assert.equal(restored, 1);
    assert.deepEqual(bindings[0].knowledge, knowledge);
    assert.equal(directory.list()[0].purpose, 'knowledge');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// A waiting send is restored only into a session of its own kind: a save into a knowledge LLM,
// a provider send into a reply. A hand-edited file cannot make a knowledge LLM send to Slack.
test('a waiting send of the other kind is dropped on restore', async () => {
  const knowledge = { sourceUrl: 'https://app.slack.com/client/T1/C1', sourceTitle: 'general - Slack' };
  const save = { sendId: randomUUID(), provider: 'slack' as const, toolName: 'knowledge__save', text: 's', createdAt: 1, attempt: 0, files: [] };
  const cases: { reply: SavedReply; restored: string[] }[] = [
    { reply: { ...reply('send'), knowledge, meta: { ...reply('x').meta, purpose: 'knowledge' } }, restored: [] },
    { reply: { ...reply('send'), knowledge, meta: { ...reply('x').meta, purpose: 'knowledge' }, pending: save }, restored: ['knowledge__save'] },
    { reply: { ...reply('send'), pending: save }, restored: [] },
    { reply: reply('send'), restored: ['slack__send_message'] },
  ];
  for (const { reply: saved, restored } of cases) {
    const tools: string[] = [];
    const count = await restoreReplies({
      saved: [saved], directory: createReplyDirectory(), now: () => 5,
      bindings: { registerCapture: () => 'ref' }, pending: { restore: (binding, waiting) => { tools.push(waiting.toolName); const { files: _files, attempt: _attempt, ...rest } = waiting; return { ...rest, sessionId: binding.sessionId, maxLength: 32000, state: 'waiting', attachments: [], maxAttachments: 0, maxAttachmentBytes: 0 }; } },
      manager: {
        appId: 'app',
        async createReplySession() { return { ok: true, value: { id: saved.sessionId, generation: 'g2', title: '', cwd: '/tmp', state: 'running', exitCode: null, controller: null, cols: 1, rows: 1, sequence: 0 } }; },
        publish: () => {},
      },
    });
    assert.equal(count, 1, 'the reply itself always comes back');
    assert.deepEqual(tools, restored, saved.pending?.toolName);
  }
});

// A reply is resumed only by a service of the mode it started in (--no-mcp or not): the LLM was told
// either the MCP tools or its outbox files, and the other mode has neither. A record from before
// the mode existed was started with MCP.
test('a reply saved in one tool mode is not resumed by a service of the other mode', async () => {
  const base = reply('mode');
  const [files] = savedReplies({
    restorable: [{ sessionId: base.sessionId, title: base.title, cwd: base.cwd, llm: base.llm, roles: base.roles, conversationId: base.conversationId, target: base.target, tabId: base.tabId, principal: base.principal }],
    metas: [{ sessionId: base.sessionId, generation: 'g', provider: 'slack', workspaceName: 'Acme', conversationLabel: 'Acme', llm: 'claude', startedAt: 1 }],
    pending: () => null, toolMode: 'files',
  });
  assert.equal(files.toolMode, 'files');
  const dir = profile();
  try {
    assert.equal(createReplySessionStore({ profile: dir, onError: () => {} }).save([files]), true);
    assert.equal(createReplySessionStore({ profile: dir }).load()[0].toolMode, 'files');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  const old: SavedReply = { ...reply('old'), pending: null };
  const run = async (saved: SavedReply, toolMode: 'mcp' | 'files') => {
    const started: string[] = [];
    const count = await restoreReplies({
      saved: [saved], directory: createReplyDirectory(), now: () => 5, toolMode,
      bindings: { registerCapture: () => 'ref' }, pending: { restore: () => assert.fail('nothing waits') },
      manager: { appId: 'app', async createReplySession() { started.push(saved.sessionId); return { ok: true, value: { id: saved.sessionId, generation: 'g2', title: '', cwd: '/tmp', state: 'running', exitCode: null, controller: null, cols: 1, rows: 1, sequence: 0 } }; }, publish: () => {} },
    });
    return { count, started: started.length };
  };
  assert.deepEqual(await run(files, 'files'), { count: 1, started: 1 });
  assert.deepEqual(await run(files, 'mcp'), { count: 0, started: 0 });
  assert.deepEqual(await run(old, 'mcp'), { count: 1, started: 1 });
  assert.deepEqual(await run(old, 'files'), { count: 0, started: 0 });
});
