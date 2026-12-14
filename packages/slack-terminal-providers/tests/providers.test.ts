import { sendSchema, readSchema } from '../src/contracts.js';
import { afterEach, expect, test, vi } from 'vitest';
import { slackProbe, slackRead } from '../src/slack.js';
import { chatworkProbe, chatworkRead } from '../src/chatwork.js';
import { gmailProbe, gmailRead } from '../src/gmail.js';
const ids = { conversationId: 'C123456', threadId: '1700000000.000001', messageId: '1700000000.000002' };
test('Slack Threads ignores timestamp-bearing headings and resolves permalink-only root and replies', async () => {
  vi.stubGlobal('location', new URL('https://app.slack.com/client/T123456'));
  vi.stubGlobal('boot_data', { api_token: 'xoxc-fixture', team_id: 'T123456' });
  document.body.innerHTML = `
    <div class="c-virtual_list__item" data-item-key="heading-C123456-${ids.threadId}">Thread heading</div>
    <div class="c-virtual_list__item" data-item-key="root-C123456-${ids.threadId}">
      <div class="c-message_kit__message"><a class="c-timestamp" href="/archives/C123456/p1700000000000001"></a><div class="c-message_kit__text">Root</div></div>
    </div>
    <div class="c-virtual_list__item" data-item-key="C123456-${ids.threadId}-${ids.messageId}">
      <div class="c-message_kit__message"><a class="c-timestamp" href="/archives/C123456/p1700000000000002?thread_ts=${ids.threadId}"></a><div class="c-message_kit__text">Reply</div></div>
    </div>`;
  const fetch = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ ok: true, team_id: 'T123456', user_id: 'U123456' })));
  vi.stubGlobal('fetch', fetch);
  expect((await slackProbe({ ...ids, messageId: ids.threadId })).messageId).toBe(ids.threadId);
  expect((await slackProbe(ids)).messageId).toBe(ids.messageId);
  await expect(slackProbe({ ...ids, conversationId: 'COTHER' })).rejects.toThrow('TARGET_MISMATCH');
  await expect(slackProbe({ ...ids, threadId: ids.messageId })).rejects.toThrow('TARGET_MISMATCH');
  document.querySelectorAll('.c-message_kit__message').forEach(row => row.remove());
  await expect(slackProbe({ ...ids, messageId: ids.threadId })).rejects.toThrow('TARGET_MISMATCH');
  expect(fetch).toHaveBeenCalledTimes(2);
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  localStorage.clear();
});
test('Slack auth.test proves account/team; bound read refuses account switch and never exposes token', async () => {
  vi.stubGlobal('location', new URL('https://app.slack.com/client/T123456/C123456'));
  vi.stubGlobal('boot_data', { api_token: 'xoxc-fixture', team_id: 'T123456' });
  document.body.innerHTML =
    '<div data-channel-id="C123456"><div data-message-id="1700000000.000002"><a class="c-timestamp" href="/archives/C123456/p1700000000000002?thread_ts=1700000000.000001"></a></div></div>';
  const fetch = vi
    .fn()
    .mockImplementation(async () => new Response(JSON.stringify({ ok: true, team_id: 'T123456', user_id: 'U123456' })));
  vi.stubGlobal('fetch', fetch);
  const target = await slackProbe(ids);
  expect(target.accountId).toBe('U123456');
  expect(JSON.stringify(target)).not.toContain('xoxc');
  await expect(slackRead({ target: { ...target, accountId: 'UOTHER' }, limit: 100 })).rejects.toThrow(
    'TARGET_MISMATCH',
  );
  expect(fetch).toHaveBeenCalledTimes(2);
});
test('Slack read normalizes partial thread and omits attachment contents', async () => {
  vi.stubGlobal('location', new URL('https://app.slack.com/client/T123456/C123456'));
  vi.stubGlobal('boot_data', { api_token: 'xoxc-fixture', team_id: 'T123456' });
  document.body.innerHTML =
    '<div data-channel-id="C123456"><div data-message-id="1700000000.000002"><a class="c-timestamp" href="/archives/C123456/p1700000000000002?thread_ts=1700000000.000001"></a></div></div>';
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockImplementation(
        async (url: string) =>
          new Response(
            JSON.stringify(
              url.endsWith('auth.test')
                ? { ok: true, team_id: 'T123456', user_id: 'U123456' }
                : {
                    ok: true,
                    messages: [{ ts: ids.threadId, text: 'root', files: [{ secret: 'attachment' }] }],
                    has_more: true,
                    response_metadata: { next_cursor: 'next' },
                  },
            ),
          ),
      ),
  );
  const target = await slackProbe(ids);
  const value = await slackRead({ target, limit: 100 });
  expect(value.has_more).toBe(true);
  expect(JSON.stringify(value.messages)).not.toContain('attachment');
});
test('Chatwork account and current room mapping; recent history stays partial', async () => {
  vi.stubGlobal('location', new URL('https://www.chatwork.com/#!rid12345'));
  vi.stubGlobal('myid', '42');
  vi.stubGlobal('ACCESS_TOKEN', 'fixture');
  document.body.innerHTML = '<div class="_message" data-mid="555" data-rid="12345"><pre>Hello</pre></div>';
  const target = await chatworkProbe({ conversationId: '12345', threadId: '555', messageId: '555' });
  expect(target.accountId).toBe('42');
  expect(target.workspaceId).toBe('CW12345');
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ status: { success: true }, result: { chat_list: [{ id: '555', aid: 42, msg: 'hello' }] } }),
        ),
      ),
  );
  const value = await chatworkRead({ target, limit: 100 });
  expect(value.completeness).toBe('partial');
  expect(value.messages[0]?.text).toBe('hello');
  vi.stubGlobal('myid', '99');
  await expect(chatworkRead({ target, limit: 100 })).rejects.toThrow('TARGET_MISMATCH');
});
test('Gmail fixture uses selected visible DOM, hashes account, marks partial, refuses account/thread switches', async () => {
  vi.stubGlobal('location', new URL('https://mail.google.com/mail/u/0/#inbox/fixture'));
  document.body.innerHTML =
    '<a aria-label="Google Account: Me (me@example.com)"></a><main role="main"><h2 class="hP" data-legacy-thread-id="abcdef1234567890">Subject</h2><div class="adn" data-legacy-message-id="abcdef1234567891"><span class="gD" email="sender@example.com">Sender</span><div class="a3s">Visible body</div></div></main>';
  const target = await gmailProbe({
    conversationId: 'abcdef1234567890',
    threadId: 'abcdef1234567890',
    messageId: 'abcdef1234567891',
  });
  expect(target.accountId).toBe('me@example.com');
  expect(target.workspaceId).toMatch(/^GM[A-F0-9]{24}$/);
  const result = await gmailRead({ target, limit: 100 });
  expect(result.completeness).toBe('partial');
  expect(result.messages[0]?.text).toBe('Visible body');
  expect(result.attachments).toBe('unsupported');
  document.querySelector('a')?.setAttribute('aria-label', 'Google Account: Other (other@example.com)');
  await expect(gmailRead({ target, limit: 100 })).rejects.toThrow('TARGET_MISMATCH');
});
test('Slack bound send issues one mutation and rejects changed accounts before dispatch', async () => {
  const { slackSend } = await import('../src/slack.js');
  vi.stubGlobal('location', new URL('https://app.slack.com/client/T123456/C123456'));
  vi.stubGlobal('boot_data', { api_token: 'xoxc-fixture', team_id: 'T123456' });
  document.body.innerHTML =
    '<div data-channel-id="C123456"><div data-message-id="1700000000.000002"><a class="c-timestamp" href="/archives/C123456/p1700000000000002?thread_ts=1700000000.000001"></a></div></div>';
  const fetch = vi
    .fn()
    .mockImplementation(
      async (url: string) =>
        new Response(
          JSON.stringify(
            url.endsWith('auth.test')
              ? { ok: true, team_id: 'T123456', user_id: 'U123456' }
              : { ok: true, channel: 'C123456', ts: '1700000001.000001' },
          ),
        ),
    );
  vi.stubGlobal('fetch', fetch);
  const target = await slackProbe(ids);
  expect(await slackSend({ target, text: 'fixture reply' })).toEqual({ messageId: '1700000001.000001' });
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('chat.postMessage'))).toHaveLength(1);
  await expect(slackSend({ target: { ...target, accountId: 'UOTHER' }, text: 'refused' })).rejects.toThrow(
    'TARGET_MISMATCH',
  );
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('chat.postMessage'))).toHaveLength(1);
});
test('Chatwork bound send resolves selected author and performs one send_chat without replay', async () => {
  const { chatworkSend } = await import('../src/chatwork.js');
  vi.stubGlobal('location', new URL('https://www.chatwork.com/#!rid12345'));
  vi.stubGlobal('myid', '42');
  vi.stubGlobal('ACCESS_TOKEN', 'fixture');
  document.body.innerHTML = '<div class="_message" data-mid="555" data-rid="12345"><pre>Hello</pre></div>';
  const fetch = vi
    .fn()
    .mockImplementation(
      async (url: string) =>
        new Response(
          JSON.stringify({
            status: { success: true },
            result: url.includes('cmd=load_chat')
              ? { chat_list: [{ id: '555', aid: 77, msg: 'hello' }] }
              : { chat_id: '556' },
          }),
        ),
    );
  vi.stubGlobal('fetch', fetch);
  const target = await chatworkProbe({ conversationId: '12345', threadId: '555', messageId: '555' });
  expect(await chatworkSend({ target, text: 'fixture reply' })).toEqual({ messageId: '556' });
  const sends = fetch.mock.calls.filter(([url]) => url.includes('cmd=send_chat'));
  expect(sends).toHaveLength(1);
  expect(new URLSearchParams(sends[0]![1].body).get('pdata')).toContain('[rp aid=77 to=12345-555]');
});

test('unsupported attachments and arbitrary draft/DOM operations are outside all schemas', () => {
  const target = { ...ids, provider: 'slack', workspaceId: 'T123456', accountId: 'U123456' };
  expect(sendSchema.safeParse({ target, text: 'reply', attachments: [{ name: 'file' }] }).success).toBe(false);
  expect(readSchema.safeParse({ target, selector: 'button.send', script: 'click()' }).success).toBe(false);
});
