import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { z } from 'zod';
import { ReplyContext } from '@slack-terminal/runtime/reply-contracts';
import { contentScriptSource, type ContentScriptFile } from '../../browser-extension/terminal/content-scripts.cjs';
import { callable, globalValue, instance, shape } from './helpers/typed-loaders-a.cjs';

// Knowledge saved on a page must carry the workspace id a reply on that page binds to: the
// identity(row) the reply button uses and the workspaceId of the context capture(row) delivers
// to the reply session. With no identity on the page the id is null: the save stays unscoped,
// readable offline (CLI) and never by a reply LLM.
const Adapter = z.object({ rows: z.string(), identity: callable, capture: callable, knowledgeWorkspace: callable });
const Target = z.object({ provider: z.string(), workspaceId: z.string() }).nullable();
const Delivered = z.looseObject({ workspaceId: z.string() });
const hashed = (prefix: string, value: string) => prefix + createHash('sha256').update(value).digest('hex').slice(0, 24).toUpperCase();

async function site(t: TestContext, url: string, html: string, script: ContentScriptFile, global: string, rowSelector?: string) {
  const { Window } = await import('happy-dom');
  const w = new Window({ url, settings: { disableIframePageLoading: true } });
  t.after(() => w.happyDOM.close());
  Object.defineProperty(w, 'crypto', { value: webcrypto, configurable: true });
  Object.assign(w, { TextEncoder });
  w.document.body.innerHTML = html;
  w.eval(contentScriptSource(script));
  const raw = globalValue(w, global);
  const a = shape(Adapter, raw);
  const prepare = z.object({ prepareRows: callable }).safeParse(raw);
  if (prepare.success) prepare.data.prepareRows();
  const row = () => instance(w.document.querySelector(rowSelector ?? a.rows), w.Element);
  // The account hash of Gmail, X and Teams is computed asynchronously; identity is null until then.
  const binding = async () => {
    for (let i = 0; i < 40; i++) {
      const target = shape(Target, a.identity(row(), 'reply'));
      if (target) return target;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    return null;
  };
  // What the reply session is started with: the captured context, checked by its contract.
  const delivered = async () => {
    const context = await a.capture(row(), () => true, undefined, 'reply');
    assert.equal(ReplyContext.safeParse(context).success, true, 'capture delivers a valid reply context');
    return Delivered.parse(context).workspaceId;
  };
  const knowledge = async () => z.string().nullable().parse(await a.knowledgeWorkspace());
  // All three agree, and name the expected provider and workspace.
  const agree = async (provider: string, workspaceId: string) => {
    const bound = await binding();
    assert.equal(bound?.provider, provider);
    assert.equal(bound?.workspaceId, workspaceId, 'identity');
    assert.equal(await delivered(), workspaceId, 'capture');
    assert.equal(await knowledge(), workspaceId, 'knowledge');
  };
  return { w, knowledge, agree, delivered };
}

test('Slack: the team in the URL, as the reply binding and the captured context carry it; no team saves unscoped', async t => {
  const message = (text: string) => `<div class="c-message_kit__message" data-message-id="1720000000.000001"><span class="c-message_kit__sender">QA</span><div class="c-message_kit__text">${text}</div></div>`;
  const html = message('本文') + `<div class="p-thread_view"><div class="p-thread_view__root">${message('本文')}</div></div>`;
  const s = await site(t, 'https://app.slack.com/client/T000001/C000001', html, 'slack-context.js', 'slackReplyCapture', '.p-thread_view .c-message_kit__message');
  await s.agree('slack', 'T000001');
  s.w.happyDOM.setURL('https://app.slack.com/client/T000002/C000001');
  await s.agree('slack', 'T000002');
  s.w.happyDOM.setURL('https://app.slack.com/client/');
  assert.equal(await s.knowledge(), null);
  await assert.rejects(s.delivered());
});

test('Chatwork: the open room, as replies bind it; switching rooms switches the workspace; no room saves unscoped', async t => {
  const message = (room: string) => `<div class="_message" data-mid="2154944676384604160" data-rid="${room}"><p data-testid="timeline_user-name">Sender</p><pre>本文</pre></div>`;
  const s = await site(t, 'https://www.chatwork.com/#!rid900000001', message('900000001'), 'chatwork-context.js', 'chatworkReplyCapture');
  await s.agree('chatwork', 'CW900000001');
  s.w.document.body.innerHTML = message('900000002');
  s.w.location.hash = '#!rid900000002';
  await s.agree('chatwork', 'CW900000002');
  s.w.location.hash = '';
  assert.equal(await s.knowledge(), null);
  await assert.rejects(s.delivered());
});

test('Gmail: the signed-in account hash, as replies bind it; another account differs; no account saves unscoped', async t => {
  const html = '<a aria-label="Google Account: Name (test@example.com)"></a><main role="main"><h2 class="hP" data-legacy-thread-id="1234567890abcdef">Subject</h2><div class="adn" data-legacy-message-id="abcdef1234567890"><div class="gE"><span class="gD" email="sender@example.com" name="Sender"></span></div><div class="a3s">本文</div></div></main>';
  const s = await site(t, 'https://mail.google.com/mail/u/0/#inbox/abc', html, 'gmail-context.js', 'gmailReplyCapture');
  await s.agree('gmail', hashed('GM', 'test@example.com'));
  const account = instance(s.w.document.querySelector('a[aria-label]'), s.w.Element);
  account.setAttribute('aria-label', 'Google Account: Name (other@example.com)');
  await s.agree('gmail', hashed('GM', 'other@example.com'));
  account.remove();
  assert.equal(await s.knowledge(), null);
  await assert.rejects(s.delivered());
});

test('X: the signed-in handle hash, as replies bind it; another handle differs; no handle saves unscoped', async t => {
  const article = '<article data-testid="tweet"><div data-testid="User-Name"><a href="/other_user">other_user</a><a role="link" href="/other_user/status/1234567890123456789012345"><time></time></a></div><div data-testid="tweetText">本文</div><div role="group"><button data-testid="reply"></button></div></article>';
  const s = await site(t, 'https://x.com/home', '<nav><a data-testid="AppTabBar_Profile_Link" href="/Haru_Design"></a></nav>' + article, 'x-context.js', 'xReplyCapture');
  await s.agree('x', hashed('XA', 'haru_design'));
  const profile = instance(s.w.document.querySelector('[data-testid="AppTabBar_Profile_Link"]'), s.w.Element);
  profile.setAttribute('href', '/Another_One');
  await s.agree('x', hashed('XA', 'another_one'));
  profile.remove();
  assert.equal(await s.knowledge(), null);
  await assert.rejects(s.delivered());
});

test('Teams: the signed-in account hash, as replies bind it; another account differs; no account saves unscoped', async t => {
  const chat = '19:abcdef0123456789@thread.v2';
  const avatar = (mri: string) => `<button data-tid="me-control-avatar-trigger"><span data-tid="me-control-avatar"><img src="https://teams.live.com/api/mt/beta/users/${encodeURIComponent(mri)}/profilepicturev2?displayname=M"></span></button>`;
  const html = avatar('8:live:.cid.0123456789abcdef') +
    `<div role="tree"><div role="treeitem" data-item-type="chat" tabindex="0" data-tabster="{&quot;observed&quot;:{&quot;names&quot;:[&quot;${chat}&quot;,&quot;LeftRailSelectedItem&quot;]}}"></div></div>` +
    `<div data-tid="chat-title">企画チーム</div>` +
    `<div data-tid="message-pane-layout"><div data-tid="chat-pane-item"><span data-tid="message-author-name">A</span><div data-tid="chat-pane-message" role="group" data-mid="1794398590778"><div id="content-1794398590778">本文</div></div></div>` +
    `<button name="send" data-tid="sendMessageCommands-send" data-track-thread-id="${chat}"></button></div>`;
  const s = await site(t, 'https://teams.live.com/v2/', html, 'teams-context.js', 'teamsReplyCapture');
  await s.agree('teams', hashed('TM', '8:live:.cid.0123456789abcdef'));
  const image = instance(s.w.document.querySelector('[data-tid="me-control-avatar"] img'), s.w.Element);
  image.setAttribute('src', `https://teams.live.com/api/mt/beta/users/${encodeURIComponent('8:live:.cid.fedcba9876543210')}/profilepicturev2`);
  await s.agree('teams', hashed('TM', '8:live:.cid.fedcba9876543210'));
  image.remove();
  assert.equal(await s.knowledge(), null);
  await assert.rejects(s.delivered());
});
