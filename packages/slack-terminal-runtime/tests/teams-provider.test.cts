import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { upstream, supervised } from './provider-harness.cjs';
import { createProviderDispatcher } from '../src/provider-dispatch.cjs';
import { createOperationLedger } from '../src/operation-ledger.cjs';
import { BoundTarget, ReplyContext } from '../src/reply-contracts.cjs';
import { replyPrompt } from '../src/replies.cjs';
import { conversationLabel } from '../src/reply-directory.cjs';
import { createSettings, providerFor } from '../src/settings.cjs';
import { createReplyPreferences, defaultPreferences } from '../src/reply-preferences.cjs';

// Personal Microsoft Teams (teams.live.com): chats are flat, so the chat id is
// both conversation and thread; the account is the signed-in MRI.
const workspaceId = 'TM' + 'A'.repeat(24);
const chat = '19:abcdef0123456789@thread.v2';
const mid = '1794398590778';
const teamsTarget = Object.freeze({
  provider: 'teams' as const,
  connectionId: 'profile-A',
  workspaceId,
  accountId: '8:live:.cid.0123456789abcdef',
  conversationId: chat,
  threadId: chat,
  messageId: mid,
});
const binding = Object.freeze({ sessionId: 'session-T', credentialRef: 'capture-T', target: teamsTarget, tabId: 7, principal: 'user-A' });
const context = {
  provider: 'teams',
  workspaceId,
  workspaceName: 'Teams · Example User',
  accountId: '8:live:.cid.0123456789abcdef',
  channelId: chat,
  threadTs: chat,
  messageTs: mid,
  messages: [{ ts: mid, author: 'A', text: '選んだメッセージ' }],
  completeness: 'partial',
  note: '画面に表示されているメッセージ1件を使用します。',
} as const;
function tempProfile(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teams-provider-'));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a Teams context parses and binds to its account', () => {
  assert.equal(ReplyContext.safeParse(context).success, true);
  assert.equal(ReplyContext.safeParse({ ...context, channelId: '48:notes', threadTs: '48:notes' }).success, true, 'self chat');
  assert.equal(BoundTarget.safeParse(teamsTarget).success, true);
  assert.equal(ReplyContext.safeParse({ ...context, threadTs: '19:other@thread.v2' }).success, false, 'flat chat: thread is the chat');
  assert.equal(ReplyContext.safeParse({ ...context, channelId: 'general', threadTs: 'general' }).success, false);
  assert.equal(ReplyContext.safeParse({ ...context, messageTs: '1326008426208636414', messages: [{ ...context.messages[0], ts: '1326008426208636414' }] }).success, false, 'a client-side id is not yet a sent message');
  assert.equal(ReplyContext.safeParse({ ...context, accountId: 'someone@example.com' }).success, false);
  assert.equal(ReplyContext.safeParse({ ...context, workspaceId: 'TM123' }).success, false);
});

test('Teams workspace folders map to teams', t => {
  assert.equal(providerFor(workspaceId), 'teams');
  const settings = createSettings({ profile: tempProfile(t) });
  settings.setWorkspace(workspaceId, { name: 'Teams', path: os.tmpdir(), provider: 'teams' });
  assert.equal(settings.getWorkspace(workspaceId)?.provider, 'teams');
  const store = createReplyPreferences({ profile: tempProfile(t) });
  const preferences = defaultPreferences();
  preferences.llm = 'codex';
  store.save('teams', preferences);
  assert.equal(store.read('teams').llm, 'codex');
  assert.equal(store.read('slack').llm, 'claude');
});

test('the Teams prompt sends a plain message in the same chat', () => {
  const prompt = replyPrompt(ReplyContext.parse(context));
  assert.match(prompt, /teams__send_message/);
  assert.match(prompt, /operationId/);
  assert.match(prompt, /引用せず/);
  assert.doesNotMatch(prompt, /全員に返信|gmail__send_message|slack__send_message/);
  assert.equal(conversationLabel(ReplyContext.parse(context)), 'Teams · Example User');
});

test('teams__send_message is dispatched once through the ledger for a Teams binding', async t => {
  const dir = tempProfile(t);
  const supervisor = await upstream();
  t.after(() => supervisor.disconnect());
  supervisor.setTools(['teams__inspect_context', 'teams__send_message']);
  supervisor.setHandler(async params => ({
    content: [{ type: 'text', text: JSON.stringify(params.name === 'teams__inspect_context' ? (({ connectionId: _c, ...identity }) => identity)(teamsTarget) : { messageId: mid }) }],
  }));
  const dispatcher = createProviderDispatcher({ supervisor: supervised(supervisor), ledger: createOperationLedger({ profile: dir }) });
  const call = { binding, toolName: 'teams__send_message', operationId: 'operation-T', arguments: { text: '了解です' } };
  const first = await dispatcher.dispatch(call);
  assert.equal(first.ok, true);
  assert.deepEqual(await dispatcher.dispatch(call), first);
  assert.equal(supervisor.calls.filter(c => c.name === 'teams__send_message').length, 1);
});

test('a Teams send longer than 20000 characters is refused before the ledger', async t => {
  const dir = tempProfile(t);
  const supervisor = await upstream();
  t.after(() => supervisor.disconnect());
  supervisor.setTools(['teams__inspect_context', 'teams__send_message']);
  const dispatcher = createProviderDispatcher({ supervisor: supervised(supervisor), ledger: createOperationLedger({ profile: dir }) });
  const result = await dispatcher.dispatch({ binding, toolName: 'teams__send_message', operationId: 'operation-L', arguments: { text: 'a'.repeat(20001) } });
  assert.equal(result.ok, false);
  assert.equal(supervisor.calls.length, 0);
});
