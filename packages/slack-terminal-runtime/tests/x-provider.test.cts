import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { upstream, supervised } from './provider-harness.cjs';
import { createProviderDispatcher, type DispatchCall } from '../src/provider-dispatch.cjs';
import { createOperationLedger } from '../src/operation-ledger.cjs';
import { ReplyContext } from '../src/reply-contracts.cjs';
import { replyPrompt } from '../src/replies.cjs';
import { createSettings, providerFor } from '../src/settings.cjs';
import { createReplyPreferences, defaultPreferences } from '../src/reply-preferences.cjs';

const workspaceId = 'XA' + 'A'.repeat(24);
const xTarget = Object.freeze({
  provider: 'x' as const,
  connectionId: 'profile-A',
  workspaceId,
  accountId: 'haru_design',
  conversationId: '1234567890',
  threadId: 'reply',
  messageId: '1234567890',
});
const xBinding = Object.freeze({ sessionId: 'session-X', credentialRef: 'capture-X', target: xTarget, tabId: 7, principal: 'user-A' });
const replyContext = {
  provider: 'x',
  mode: 'reply',
  workspaceId,
  workspaceName: 'X · @haru_design',
  accountHandle: 'Haru_Design',
  channelId: '1234567890',
  threadTs: 'reply',
  messageTs: '1234567890',
  messages: [{ ts: '1234567890', author: 'other_user', text: '選んだポスト' }],
  completeness: 'partial',
  note: '画面に表示されているポストから1件を取得しました。',
} as const;
const postContext = {
  ...replyContext,
  mode: 'post',
  channelId: 'home',
  threadTs: 'post',
  messageTs: 'home',
  messages: [],
  memo: '',
} as const;

function tempProfile(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x-provider-'));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function setup(t: TestContext) {
  const dir = tempProfile(t);
  const supervisor = await upstream();
  t.after(() => supervisor.disconnect());
  supervisor.setTools(['x__read_posts', 'x__open_composer']);
  supervisor.setHandler(params => {
    const value = params.name === 'x__inspect_context'
      ? (({ connectionId: _connectionId, ...identity }) => identity)(xTarget)
      : { intentUrl: 'https://x.com/intent/post?text=a&in_reply_to=1234567890' };
    return { content: [{ type: 'text', text: JSON.stringify(value) }] };
  });
  const ledger = createOperationLedger({ profile: dir });
  return { supervisor, dispatcher: createProviderDispatcher({ supervisor: supervised(supervisor), ledger }) };
}
const compose = (overrides: Partial<DispatchCall> = {}): DispatchCall => ({
  binding: xBinding,
  toolName: 'x__open_composer',
  operationId: 'operation-x',
  arguments: { text: 'リプライ本文' },
  ...overrides,
});

test('x__open_composer rejects 4001 chars before ledger begin', async t => {
  const h = await setup(t);
  const result = await h.dispatcher.dispatch(compose({ arguments: { text: 'あ'.repeat(4001) } }));
  assert.deepEqual(result, { ok: false, code: 'CAPABILITY_UNAVAILABLE' });
  assert.equal(h.supervisor.calls.length, 0);
});

test('x__open_composer with the same operationId returns the ledger result without a second call', async t => {
  const h = await setup(t);
  const first = await h.dispatcher.dispatch(compose());
  assert.equal(first.ok, true);
  assert.deepEqual(await h.dispatcher.dispatch(compose()), first);
  assert.equal(h.supervisor.calls.filter(c => c.name === 'x__open_composer').length, 1);
  const [tool] = (await h.dispatcher.catalog(xBinding)).filter(t => t.name === 'x__open_composer');
  assert.match(JSON.stringify(tool?.inputSchema), /"maxLength":4000/);
});

test('XContext enforces mode, home target and memo rules', () => {
  assert.equal(ReplyContext.safeParse(replyContext).success, true);
  assert.equal(ReplyContext.safeParse({ ...replyContext, mode: 'quote', threadTs: 'quote' }).success, true);
  assert.equal(ReplyContext.safeParse(postContext).success, true);
  assert.equal(ReplyContext.safeParse({ ...postContext, memo: '今日の学び' }).success, true);
  assert.equal(ReplyContext.safeParse({ ...replyContext, threadTs: 'quote' }).success, false, 'threadTs must equal mode');
  assert.equal(ReplyContext.safeParse({ ...replyContext, memo: 'x' }).success, false, 'memo only for post');
  assert.equal(ReplyContext.safeParse({ ...replyContext, messages: [] }).success, false, 'selected post required');
  assert.equal(ReplyContext.safeParse({ ...postContext, messages: replyContext.messages }).success, false, 'post has no source');
  assert.equal(ReplyContext.safeParse({ ...postContext, channelId: '1234567890' }).success, false, 'post targets home');
  assert.equal(ReplyContext.safeParse({ ...replyContext, workspaceId: 'XA123' }).success, false);
  assert.equal(ReplyContext.safeParse({ ...replyContext, accountHandle: 'has space' }).success, false);
});

test('xPrompt explains mode, 140 chars and that the user presses ポストする', () => {
  const roles = defaultPreferences().roles.filter(role => role.selected);
  const reply = replyPrompt(ReplyContext.parse(replyContext), roles);
  assert.match(reply, /リプライ/);
  assert.match(reply, /140/);
  assert.match(reply, /x__open_composer/);
  assert.match(reply, /operationId/);
  assert.match(reply, /ポストする/);
  assert.match(reply, /Noscratchアプリ/);
  assert.match(reply, /Xの投稿画面を開く/);
  assert.match(reply, /結果はこの画面に返りません/);
  assert.doesNotMatch(reply, /x__send_message/);
  assert.match(reply, /新しいタブ/);
  assert.match(reply, /knowledge__search/);
  const quote = replyPrompt(ReplyContext.parse({ ...replyContext, mode: 'quote', threadTs: 'quote' }), roles);
  assert.match(quote, /引用ダイアログ/);
  assert.doesNotMatch(quote, /新しいタブ/);
  const empty = replyPrompt(ReplyContext.parse(postContext), roles);
  assert.match(empty, /何について投稿しますか/);
  const memo = replyPrompt(ReplyContext.parse({ ...postContext, memo: '新機能のお知らせ' }), roles);
  assert.match(memo, /新機能のお知らせ/);
  assert.doesNotMatch(memo, /何について投稿しますか/);
});

test('XA workspace maps to x provider folder', t => {
  assert.equal(providerFor(workspaceId), 'x');
  const settings = createSettings({ profile: tempProfile(t) });
  settings.setWorkspace(workspaceId, { name: 'X · @haru', path: os.tmpdir(), provider: 'x' });
  assert.equal(settings.getWorkspace(workspaceId)?.provider, 'x');
});

test('x preferences are stored separately from slack', t => {
  const store = createReplyPreferences({ profile: tempProfile(t) });
  const preferences = defaultPreferences();
  preferences.llm = 'codex';
  store.save('x', preferences);
  assert.equal(store.read('x').llm, 'codex');
  assert.equal(store.read('slack').llm, 'claude');
});
