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
