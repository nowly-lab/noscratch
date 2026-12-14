import { expect, test, vi } from 'vitest';
import { z } from 'zod';
import { executeRequest, type ExecutionScripting, type ExecutionTabs, type InjectionReply } from '../../../apps/browser-extension/terminal/execute.js';
import { parseXIntent } from '../../../apps/browser-extension/terminal/x-composer.js';
import { xIntentUrl } from '../src/x.js';

type Json = z.infer<ReturnType<typeof z.json>>;
type Mode = 'reply' | 'quote' | 'post';
const postId = '1234567890';
const target = (mode: Mode, id = postId) => ({
  provider: 'x',
  workspaceId: 'XA' + 'A'.repeat(24),
  accountId: 'haru_design',
  conversationId: mode === 'post' ? 'home' : id,
  threadId: mode,
  messageId: mode === 'post' ? 'home' : id,
});
const args = (mode: Mode, text = 'あ'): Record<string, Json> => ({ text, target: target(mode), __slackTerminal: { connectionId: 'c', tabId: 7, generation: '1' } });
const replyUrl = `https://x.com/intent/post?text=%E3%81%82&in_reply_to=${postId}`;
const request = (argumentsValue: Record<string, Json>) => ({ id: 'a0452d4a-08de-4eb1-b15f-60f7bcd46c80', type: 'execute', provider: 'x', tool: 'x__open_composer', tabId: 7, arguments: argumentsValue });
type CreateOptions = { url: string; index: number; windowId: number; openerTabId: number; active: boolean };
function harness(result: Json = { intentUrl: replyUrl }) {
  let calls = 0;
  const scripting: ExecutionScripting = {
    executeScript: async <Args extends Json[], Result>(_input: chrome.scripting.ScriptInjection<Args, Result>): Promise<InjectionReply[]> => {
      calls++;
      if (calls === 1) return [{ frameId: 0, documentId: 'original' }];
      return [{ frameId: 0, documentId: 'original', result: { result } }];
    },
  };
  const create = vi.fn(async (_options: CreateOptions) => ({ id: 42 }));
  const tabs: ExecutionTabs = { get: async () => ({ url: `https://x.com/other_user/status/${postId}`, index: 3, windowId: 9 }), create };
  return { calls: () => calls, scripting, tabs, create };
}

test('x__open_composer opens exactly one tab next to the source with the validated intent URL', async () => {
  const h = harness();
  const r = request(args('reply'));
  expect(await executeRequest(r, h.scripting, h.tabs)).toEqual({ id: r.id, result: { opened: true, composer: 'new-tab', composerTabId: '42' } });
  expect(h.create).toHaveBeenCalledTimes(1);
  expect(h.create).toHaveBeenCalledWith({ url: replyUrl, index: 4, windowId: 9, openerTabId: 7, active: true });
});

test('x__open_composer opens a new post intent with only the approved text', async () => {
  const h = harness({ intentUrl: 'https://x.com/intent/post?text=%E3%81%82' });
  await executeRequest(request(args('post')), h.scripting, h.tabs);
  expect(h.create).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://x.com/intent/post?text=%E3%81%82' }));
});

test('x__open_composer reports the in-page quote dialog without opening a tab', async () => {
  const h = harness({ dialog: 'quote', inserted: true });
  const r = request(args('quote'));
  expect(await executeRequest(r, h.scripting, h.tabs)).toEqual({ id: r.id, result: { opened: true, composer: 'quote-dialog' } });
  expect(h.create).not.toHaveBeenCalled();
});

test('a page result that differs from the bound request never opens a tab', async () => {
  const cases: [Record<string, Json>, Json][] = [
    [args('reply'), { intentUrl: `https://x.com/intent/post?text=changed&in_reply_to=${postId}` }],
    [args('reply'), { intentUrl: 'https://x.com/intent/post?text=%E3%81%82&in_reply_to=999' }],
    [args('reply'), { intentUrl: 'https://x.com/intent/post?text=%E3%81%82' }],
    [args('post'), { intentUrl: replyUrl }],
    [args('reply'), { dialog: 'quote', inserted: true }],
    [args('quote'), { intentUrl: replyUrl }],
    [{ text: 'あ' }, { intentUrl: replyUrl }],
    [args('reply'), { intentUrl: 'https://evil.example/intent/post?text=a' }],
    [args('reply'), { messageId: 'sent' }],
    [args('quote'), { dialog: 'quote', inserted: false }],
    [args('reply'), null],
  ];
  for (const [argumentsValue, result] of cases) {
    const h = harness(result);
    await expect(executeRequest(request(argumentsValue), h.scripting, h.tabs), JSON.stringify(result)).rejects.toThrow('TARGET_MISMATCH');
    expect(h.create).not.toHaveBeenCalled();
  }
});

test('x tools run only on x.com tabs', async () => {
  const h = harness();
  h.tabs.get = async () => ({ url: 'https://app.slack.com/client/T123/C123' });
  await expect(executeRequest(request(args('reply')), h.scripting, h.tabs)).rejects.toThrow('TARGET_MISMATCH');
  expect(h.calls()).toBe(0);
});

test('parseXIntent rejects other hosts, paths and extra params', () => {
  expect(parseXIntent(replyUrl).toString()).toBe(replyUrl);
  expect(parseXIntent('https://x.com/intent/post?text=a').searchParams.get('text')).toBe('a');
  for (const bad of [
    'https://evil.example/intent/post?text=a',
    'http://x.com/intent/post?text=a',
    'https://x.com/compose/post?text=a',
    'https://x.com/intent/post?text=a&via=someone',
    'https://x.com/intent/post?text=a&in_reply_to=1&url=https%3A%2F%2Fx.com%2Fi%2Fstatus%2F5',
    'https://x.com/intent/post?text=a&in_reply_to=abc',
    'https://x.com/intent/post?text=a&url=https%3A%2F%2Fx.com%2Fi%2Fstatus%2F5',
    'https://x.com/intent/post?in_reply_to=1',
    'https://user@x.com/intent/post?text=a',
  ])
    expect(() => parseXIntent(bad), bad).toThrow('TARGET_MISMATCH');
});

test('the page-built intent for spaces, newlines and symbols matches the trusted expectation', async () => {
  for (const mode of ['reply', 'post'] as const) {
    const text = 'a b\n2行目 & #tag + 😀';
    const h = harness({ intentUrl: xIntentUrl({ ...target(mode), provider: 'x' }, text) });
    await executeRequest(request(args(mode, text)), h.scripting, h.tabs);
    expect(new URL(h.create.mock.calls[0]![0].url).searchParams.get('text')).toBe(text);
  }
});
