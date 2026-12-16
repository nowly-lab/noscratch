import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as os from 'node:os';
import { randomUUID } from 'node:crypto';
import { createSessionManager } from '../src/sessions.cjs';
import { target } from './provider-harness.cjs';
import type { Activity, Pty, PtyExit, PtyOptions, Response, Session } from '../src/types.cjs';

type Fake = Pty & { options: PtyOptions; prompt: string; output(data: string): void; exit(): void; activity(type: Activity): void };
const harness = (llm: 'claude' | 'codex' = 'claude') => {
  let clock = 1_000_000;
  const spawned: Fake[] = [];
  const manager = createSessionManager({
    cwd: os.tmpdir(), shell: '/bin/sh', now: () => clock,
    spawn: () => { throw Error('No shell expected'); },
    prepareReply: () => ({ mcp: { endpoint: 'http://127.0.0.1:1/mcp', token: 'a'.repeat(64) }, dispose() {} }),
    spawnReply(prompt, options) {
      let data: ((value: string) => void) | undefined, exit: ((event: PtyExit) => void) | undefined, activity: ((event: { type: Activity }) => void) | undefined;
      const child: Fake = {
        options, prompt, write() {}, resize() {}, kill() { exit?.({ exitCode: 0 }); },
        onData(fn) { data = fn; return { dispose() {} }; }, onExit(fn) { exit = fn; return { dispose() {} }; },
        ...(llm === 'codex' ? { onActivity(fn: (event: { type: Activity }) => void) { activity = fn; return { dispose() {} }; } } : {}),
        get conversationId() { return options.conversation?.id ?? (llm === 'codex' ? 'thread-1' : undefined); },
        output(value) { data?.(value); }, exit() { exit?.({ exitCode: 0 }); }, activity(type) { activity?.({ type }); },
      };
      spawned.push(child);
      return child;
    },
  });
  const command = (prompt?: string) => ({ op: 'create' as const, appId: manager.appId, requestId: randomUUID(), cwd: os.tmpdir(), title: 'Claude Code · Acme', replyLlm: llm, ...(prompt ? { codexPrompt: prompt } : {}) });
  const binding = { target, credentialRef: 'ref', tabId: 7 };
  return { manager, spawned, command, binding, tick(ms: number) { clock += ms; } };
};
const session = (response: Response): Session => {
  assert.ok(response.ok, JSON.stringify(response));
  const value = response.value;
  if (value === null || !('generation' in value) || !('state' in value)) throw Error('Expected a session');
  return value;
};
const settle = () => new Promise(r => setTimeout(r, 10));

test('a new Claude reply chooses its conversation id up front and lists as restorable', async () => {
  const h = harness();
  const started = session(await h.manager.createReplySession('c', h.command('draft'), h.binding, 'principal-1'));
  const spawned = h.spawned[0];
  assert.ok(spawned);
  assert.equal(spawned.options.conversation?.resume, false);
  assert.match(spawned.options.conversation?.id ?? '', /^[0-9a-f-]{36}$/);
  assert.deepEqual(h.manager.restorable().map(r => ({ id: r.sessionId, conversationId: r.conversationId, principal: r.principal, tabId: r.tabId, llm: r.llm })),
    [{ id: started.id, conversationId: spawned.options.conversation?.id, principal: 'principal-1', tabId: 7, llm: 'claude' }]);
});

test('restoring keeps the session id, takes a new generation and resumes the same conversation', async () => {
  const h = harness();
  const sessionId = randomUUID();
  const restored = session(await h.manager.createReplySession('restore', h.command(), h.binding, 'principal-1', { sessionId, conversation: { id: 'conv-1', resume: true } }));
  assert.equal(restored.id, sessionId);
  assert.equal(restored.state, 'running');
  assert.deepEqual(h.spawned[0]?.options.conversation, { id: 'conv-1', resume: true });
  assert.equal(h.spawned[0]?.prompt, '');
  const again = await h.manager.createReplySession('restore', h.command(), { ...h.binding, tabId: 8 }, 'principal-1', { sessionId, conversation: { id: 'conv-1', resume: true } });
  assert.equal(again.ok, false);
});

test('ended, stopped and shell sessions are not restorable', async () => {
  const h = harness();
  const ended = session(await h.manager.createReplySession('c', h.command('a'), h.binding, 'p'));
  h.spawned[0]?.exit(); await settle();
  assert.equal(h.manager.list().find(s => s.id === ended.id)?.state, 'exited');
  const stopped = session(await h.manager.createReplySession('c', h.command('b'), { ...h.binding, tabId: 9 }, 'p'));
  await h.manager.request('c', { op: 'stop', appId: h.manager.appId, sessionId: stopped.id, generation: stopped.generation, requestId: randomUUID() });
  assert.deepEqual(h.manager.restorable(), []);
});

test('update waits while Claude writes and proceeds once every reply has been quiet for 60 seconds', async () => {
  const h = harness();
  await h.manager.createReplySession('c', h.command('draft'), h.binding, 'p');
  h.spawned[0]?.output('drafting…'); await settle();
  h.tick(30_000);
  assert.equal((await h.manager.prepareUpdate()).status, 'busy');
  h.tick(30_000);
  assert.equal((await h.manager.prepareUpdate()).status, 'ready');
});

test('update waits for a Codex turn in progress', async () => {
  const h = harness('codex');
  await h.manager.createReplySession('c', h.command('draft'), h.binding, 'p');
  h.spawned[0]?.activity('turn-start'); await settle();
  h.tick(120_000);
  assert.equal((await h.manager.prepareUpdate()).status, 'busy');
  h.spawned[0]?.activity('turn-end'); await settle();
  assert.equal((await h.manager.prepareUpdate()).status, 'ready');
});

test('update waits when the replies could not be saved', async () => {
  let saved = false;
  const manager = createSessionManager({ cwd: os.tmpdir(), shell: '/bin/sh', spawn: () => { throw Error('none'); }, canUpdate: () => saved });
  assert.equal((await manager.prepareUpdate()).status, 'busy');
  saved = true;
  assert.equal((await manager.prepareUpdate()).status, 'ready');
});

test('a tracked Codex reply that only repaints its screen does not hold the update', async () => {
  const h = harness('codex');
  await h.manager.createReplySession('c', h.command('draft'), h.binding, 'p');
  h.tick(5_000);
  h.spawned[0]?.output('repaint'); await settle();
  assert.equal((await h.manager.prepareUpdate()).status, 'ready');
});

test('a Codex thread learned later and a rebound tab are reported right away', async () => {
  let changes = 0, learn: (id: string) => void = () => {};
  let conversationId: string | undefined;
  const manager = createSessionManager({
    cwd: os.tmpdir(), shell: '/bin/sh', spawn: () => { throw Error('none'); }, onReplyChange: () => { changes++; },
    prepareReply: () => ({ mcp: { endpoint: 'http://127.0.0.1:1/mcp', token: 'a'.repeat(64) }, dispose() {} }),
    spawnReply: () => ({ write() {}, resize() {}, kill() {}, onData() {}, onExit() {}, get conversationId() { return conversationId; },
      onConversation(fn: (id: string) => void) { learn = fn; return { dispose() {} }; } }),
  });
  const created = session(await manager.createReplySession('c', { op: 'create', appId: manager.appId, requestId: randomUUID(), cwd: os.tmpdir(), title: 't', replyLlm: 'codex', codexPrompt: 'p' }, { target, credentialRef: 'r', tabId: 7 }, 'p'));
  const before = changes;
  conversationId = 'thread-1'; learn('thread-1');
  assert.equal(changes, before + 1);
  assert.ok(manager.rebindReplyTab({ sessionId: created.id, generation: created.generation, principal: 'p', connectionId: target.connectionId, fromTabId: 7, toTabId: 8 }));
  assert.equal(changes, before + 2);
  assert.equal(manager.restorable()[0]?.tabId, 8);
});
