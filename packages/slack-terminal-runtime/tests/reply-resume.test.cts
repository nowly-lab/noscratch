import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { makeRuntime } from './fixtures/runtime.cjs';
import { defaultPreferences } from '../src/reply-preferences.cjs';
import type { BoundTarget, Pty, PtyExit, PtyOptions, Response, Session } from '../src/types.cjs';

const target = (): BoundTarget => ({ provider: 'slack', connectionId: 'trusted-profile', workspaceId: 'T123456', accountId: 'U123456', conversationId: 'C123456', threadId: '1710000000.000001', messageId: '1710000000.000001' });
const context = () => ({ workspaceId: 'T123456', workspaceName: 'Acme 開発', channelId: 'C123456', messageTs: '1710000000.000001', threadTs: '1710000000.000001', messages: [{ ts: '1710000000.000001', author: 'User', text: 'Reply' }], completeness: 'complete', note: '' });
const session = (r: Response): Session => { if (r.ok && r.value && 'id' in r.value && 'generation' in r.value) return r.value; throw Error('Expected a session: ' + JSON.stringify(r)); };
const replies = (r: Response) => { if (r.ok && r.value && 'replies' in r.value) return r.value.replies; throw Error('Expected a reply list'); };

// Replies whose fake LLM reports the conversation id it was started with, like the real CLIs.
const llm = () => {
  const launched: { prompt: string; options: PtyOptions }[] = [];
  const spawnReply = (prompt: string, options: PtyOptions): Pty => {
    launched.push({ prompt, options });
    let exit: ((event: PtyExit) => void) | undefined;
    return { write() {}, resize() {}, onData() {}, onExit(fn) { exit = fn; }, kill() { exit?.({ exitCode: 0 }); }, conversationId: options.conversation?.id };
  };
  return { launched, spawnReply };
};
// Saved replies resume in the background after the service is up; tests wait for that.
const start = async (profile: string, fake: { spawnReply: (prompt: string, options: PtyOptions) => Pty }) => {
  const rt = await makeRuntime({ profile, now: () => 1_000_000, spawnReply: fake.spawnReply, resolveCapture: async () => ({ target: target() }) });
  await rt.resumeSaved();
  return rt;
};

test('a reply running when the service stops comes back in the same conversation on the next start', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-resume-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const first = llm();
  const before = await start(profile, first);
  const started = session(await before.command('a', 'reply-start', { requestId: randomUUID(), issuedAt: 1_000_000, captureId: 'c1', context: context() }, 'device'));
  const conversation = first.launched[0]?.options.conversation;
  assert.equal(conversation?.resume, false);
  const token = first.launched[0]?.options.mcp?.token ?? '';
  await before.stop();

  const file = path.join(profile, 'reply-sessions.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(raw.includes(started.id));
  assert.ok(token.length === 64 && !raw.includes(token), 'the reply credential is never saved');
  assert.ok(!raw.includes('Reply"') && !raw.includes('返信案'), 'the conversation text and prompt are never saved');

  const second = llm();
  const after = await start(profile, second);
  t.after(() => after.stop());
  const resumed = after.manager.list().find(s => s.id === started.id);
  assert.equal(resumed?.state, 'running');
  assert.notEqual(resumed?.generation, started.generation);
  assert.deepEqual(second.launched[0]?.options.conversation, { id: conversation?.id, resume: true });
  assert.equal(second.launched[0]?.prompt, '');
  assert.ok(second.launched[0]?.options.mcp?.token, 'a fresh reply credential is issued');
  const meta = replies(after.replyControl.list()).find(entry => entry.sessionId === started.id);
  assert.equal(meta?.conversationLabel, 'Acme 開発');
  assert.equal(meta?.generation, resumed?.generation);
  assert.equal(meta?.resumedAt, 1_000_000);
  assert.equal(after.manager.ownsReply(started.id, 'device'), true);

  // A reply the person ended is not brought back.
  assert.equal((await after.command('a', 'stop', { sessionId: started.id, generation: resumed?.generation, requestId: randomUUID() }, 'device')).ok, true);
  await after.stop();
  const third = llm();
  const later = await start(profile, third);
  t.after(() => later.stop());
  assert.deepEqual(later.manager.list(), []);
  assert.equal(third.launched.length, 0);
});

test('a saved reply whose folder is gone is left out and the service still starts', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-resume-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const before = await start(profile, llm());
  session(await before.command('a', 'reply-start', { requestId: randomUUID(), issuedAt: 1_000_000, captureId: 'c1', context: context() }, 'device'));
  await before.stop();
  const file = path.join(profile, 'reply-sessions.json');
  const saved = fs.readFileSync(file, 'utf8');
  assert.match(saved, /"cwd":"[^"]+"/);
  fs.writeFileSync(file, saved.replace(/"cwd":"[^"]+"/, '"cwd":"/nonexistent/noscratch-folder"'));
  const after = await start(profile, llm());
  t.after(() => after.stop());
  assert.deepEqual(after.manager.list(), []);
});

test('an unreadable saved file does not stop the service', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-resume-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  fs.writeFileSync(path.join(profile, 'reply-sessions.json'), '{broken', { mode: 0o600 });
  const after = await start(profile, llm());
  t.after(() => after.stop());
  assert.deepEqual(after.manager.list(), []);
});

test('a Codex reply whose thread is learned just before the service stops still comes back', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-resume-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  let learn: (id: string) => void = () => {};
  const launched: PtyOptions[] = [];
  const codex = { spawnReply: (_prompt: string, options: PtyOptions): Pty => {
    launched.push(options);
    let id = options.conversation?.id, exit: ((event: PtyExit) => void) | undefined;
    return { write() {}, resize() {}, onData() {}, onExit(fn) { exit = fn; }, kill() { exit?.({ exitCode: 0 }); },
      get conversationId() { return id; }, onConversation(fn: (value: string) => void) { learn = value => { id = value; fn(value); }; return { dispose() {} }; } };
  } };
  const before = await start(profile, codex);
  await before.command('mac', 'reply-preferences', { provider: 'slack', preferences: { ...defaultPreferences(), llm: 'codex' } });
  const started = session(await before.command('a', 'reply-start', { requestId: randomUUID(), issuedAt: 1_000_000, captureId: 'c1', context: context() }, 'device'));
  learn('thread-late');
  await before.stop();
  const after = await start(profile, codex);
  t.after(() => after.stop());
  assert.equal(after.manager.list().find(s => s.id === started.id)?.state, 'running');
  assert.deepEqual(launched.at(-1)?.conversation, { id: 'thread-late', resume: true });
});

test('when the replies cannot be saved, an update waits instead of losing them', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-resume-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  let clock = 1_000_000;
  const fake = llm();
  const rt = await makeRuntime({ profile, now: () => clock, spawnReply: fake.spawnReply, resolveCapture: async () => ({ target: target() }) });
  t.after(() => rt.stop());
  await rt.resumeSaved();
  session(await rt.command('a', 'reply-start', { requestId: randomUUID(), issuedAt: clock, captureId: 'c1', context: context() }, 'device'));
  clock += 120_000;
  assert.equal((await rt.manager.prepareUpdate()).status, 'ready', 'a quiet, saved reply lets the update in');
  const again = await makeRuntime({ profile: fs.mkdtempSync(path.join(os.tmpdir(), 'reply-resume-')), now: () => clock, spawnReply: fake.spawnReply, resolveCapture: async () => ({ target: target() }) });
  t.after(() => again.cleanup());
  await again.resumeSaved();
  // The file's place is taken by something the store must not replace.
  fs.rmSync(path.join(again.profile, 'reply-sessions.json'), { force: true });
  fs.mkdirSync(path.join(again.profile, 'reply-sessions.json'));
  session(await again.command('a', 'reply-start', { requestId: randomUUID(), issuedAt: clock, captureId: 'c2', context: context() }, 'device'));
  clock += 120_000;
  assert.equal((await again.manager.prepareUpdate()).status, 'busy');
});
