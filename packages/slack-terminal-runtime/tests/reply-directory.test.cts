import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReplyDirectory, conversationLabel } from '../src/reply-directory.cjs';
import { makeRuntime } from './fixtures/runtime.cjs';
import type { BoundTarget, ReplyContext, ReplyMeta, Response, Session } from '../src/types.cjs';
const session = (r: Response): Session => { if (r.ok && r.value && 'id' in r.value && 'generation' in r.value) return r.value; throw Error('Expected a session response'); };
const meta = (sessionId: string): ReplyMeta => ({
  sessionId, generation: 'g-' + sessionId, provider: 'x', workspaceName: 'X', conversationLabel: '@nowly_demo',
  llm: 'codex', startedAt: 1_000, xMode: 'quote',
});
const slack = (): ReplyContext => ({ workspaceId:'T123456',workspaceName:'Fixture',channelId:'C123456',messageTs:'1710000000.000001',threadTs:'1710000000.000001',messages:[{ts:'1710000000.000001',author:'User',text:'Reply'}],completeness:'complete',note:'' });
const target = (): BoundTarget => ({provider:'slack',connectionId:'trusted-profile',workspaceId:'T123456',accountId:'U123456',conversationId:'C123456',threadId:'1710000000.000001',messageId:'1710000000.000001'});

test('records reply meta and removes it with the session', async () => {
  const directory = createReplyDirectory();
  directory.record(meta('s1'));
  assert.equal(directory.list().length, 1);
  assert.equal(directory.list()[0]?.provider, 'x');
  assert.equal(directory.list()[0]?.xMode, 'quote');
  directory.remove('s1');
  assert.equal(directory.list().length, 0);

  const rt = await makeRuntime({ now: () => 5_000, resolveCapture: async () => ({ target: target(), credentialRef: 'credential' }) });
  try {
    const events: string[] = [];
    rt.manager.subscribe(event => { events.push(event.type); });
    const started = session(await rt.command('a', 'reply-start', { requestId: 'r', issuedAt: 5_000, captureId: 'c', context: slack() }, 'device'));
    const [recorded] = rt.manager.directory.list();
    assert.deepEqual(recorded, { sessionId: started.id, generation: started.generation, provider: 'slack', workspaceName: 'Fixture', conversationLabel: 'Fixture', llm: 'claude', startedAt: 5_000 });
    assert.ok(events.includes('reply-meta'));
    assert.equal((await rt.command('a', 'stop', { requestId: 'stop', sessionId: started.id, generation: started.generation })).ok, true);
    assert.deepEqual(rt.manager.directory.list(), []);
  } finally { await rt.cleanup(); }
});

test('conversation labels follow the provider', () => {
  assert.equal(conversationLabel(slack()), 'Fixture');
  assert.equal(conversationLabel({ ...slack(), provider: 'chatwork', workspaceId: 'CW1', channelId: '1', messageTs: '1', threadTs: '1', workspaceName: '制作チーム' }), '制作チーム');
  const subject = 'あ'.repeat(70);
  assert.equal(conversationLabel({ ...slack(), provider: 'gmail', workspaceId: 'GM' + 'A'.repeat(24), channelId: 'abcdef12', messageTs: 'abcdef12', threadTs: 'abcdef12', accountEmail: 'a@example.com', sourceUrl: 'https://mail.google.com/mail/u/0/', subject }), 'あ'.repeat(60));
  assert.equal(conversationLabel({ ...slack(), provider: 'x', mode: 'post', workspaceId: 'XA' + 'A'.repeat(24), channelId: 'home', messageTs: 'home', threadTs: 'post', accountHandle: 'nowly_demo', messages: [] }), '@nowly_demo');
});

test('reusing a resumed reply keeps its 再開 mark and the LLM that actually runs', () => {
  const directory = createReplyDirectory();
  directory.record({ ...meta('s1'), llm: 'claude', resumedAt: 2_000 });
  directory.record({ ...meta('s1'), llm: 'codex', startedAt: 9_000 });
  assert.deepEqual(directory.list(), [{ ...meta('s1'), llm: 'claude', resumedAt: 2_000 }]);
});
