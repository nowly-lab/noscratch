import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createReplySessionStore, type SavedReply } from '../src/reply-sessions.cjs';
import { defaultPreferences } from '../src/reply-preferences.cjs';

const reply = (text: string): SavedReply => ({
  sessionId: randomUUID(), title: 'Claude Code · Acme', cwd: '/tmp', llm: 'claude', roles: defaultPreferences().roles.filter(r => r.selected),
  conversationId: randomUUID(), tabId: 7, principal: randomUUID(),
  target: { provider: 'slack', connectionId: 'c', workspaceId: 'T1', accountId: 'U1', conversationId: 'C1', threadId: '1.1', messageId: '1.1' },
  meta: { provider: 'slack', workspaceName: 'Acme', conversationLabel: 'Acme', startedAt: 1 },
  pending: { sendId: randomUUID(), provider: 'slack', toolName: 'slack__send_message', text, createdAt: 1, attempt: 0, files: [] },
});
const profile = () => fs.mkdtempSync(path.join(os.tmpdir(), 'reply-store-'));

test('many long Japanese waiting sends still save within the private file limit, and later changes still save', () => {
  const dir = profile();
  try {
    const errors: string[] = [];
    const store = createReplySessionStore({ profile: dir, onError: code => errors.push(code) });
    const replies = Array.from({ length: 12 }, () => reply('あ'.repeat(40000)));
    store.save(replies);
    const file = path.join(dir, 'reply-sessions.json');
    assert.ok(fs.statSync(file).size <= 1024 * 1024);
    const loaded = store.load();
    assert.deepEqual(loaded.map(r => r.sessionId), replies.map(r => r.sessionId), 'every reply is kept');
    assert.ok(loaded.some(r => r.pending === null), 'waiting sends that do not fit are left out');
    assert.equal(loaded[0]?.pending?.text, 'あ'.repeat(40000), 'the newest sends are kept first');
    store.save(replies.slice(1));
    assert.equal(createReplySessionStore({ profile: dir }).load().length, 11);
    assert.deepEqual(errors, []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a saved file too large to read is replaced, and its content is never logged', () => {
  const dir = profile();
  try {
    const file = path.join(dir, 'reply-sessions.json');
    fs.writeFileSync(file, '秘密の本文'.repeat(100_000), { mode: 0o600 });
    const errors: string[] = [];
    const store = createReplySessionStore({ profile: dir, onError: code => errors.push(code) });
    assert.deepEqual(store.load(), []);
    store.save([reply('短い')]);
    assert.equal(createReplySessionStore({ profile: dir }).load().length, 1);
    fs.writeFileSync(file, '{"version":1,"replies":[{"秘密の本文"', { mode: 0o600 });
    assert.deepEqual(createReplySessionStore({ profile: dir, onError: code => errors.push(code) }).load(), []);
    assert.ok(errors.length === 2 && errors.every(code => !code.includes('秘密')), JSON.stringify(errors));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('one reply that no longer fits the saved shape does not stop the others from saving', () => {
  const dir = profile();
  try {
    const store = createReplySessionStore({ profile: dir, onError: () => {} });
    const bad = { ...reply('x'), conversationId: '' };
    store.save([bad, reply('ok')]);
    assert.equal(store.load().length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
