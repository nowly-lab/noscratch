import { createHash } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import { sendFilesSchema } from '../src/contracts.js';
import { slackFilesReady, slackProbe, slackSendFiles } from '../src/slack.js';
import { slackPlugin } from '../src/slack.js';

const ids = { conversationId: 'C123456', threadId: '1700000000.000001', messageId: '1700000000.000002' };
const file = (name: string, content: string) => ({
  name, size: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex'), data: Buffer.from(content).toString('base64'),
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});
type Call = { url: string; body: unknown };
function page(responses: (method: string, calls: Call[]) => object | Response | undefined = () => undefined) {
  vi.stubGlobal('location', new URL('https://app.slack.com/client/T123456/C123456'));
  vi.stubGlobal('boot_data', { api_token: 'xoxc-fixture', team_id: 'T123456' });
  document.body.innerHTML =
    '<div data-channel-id="C123456"><div data-message-id="1700000000.000002"><a class="c-timestamp" href="/archives/C123456/p1700000000000002?thread_ts=1700000000.000001"></a></div></div>';
  const calls: Call[] = [];
  let upload = 0;
  const fetch = vi.fn().mockImplementation(async (url: string, init: { body?: unknown } = {}) => {
    calls.push({ url, body: init.body });
    const method = url.startsWith('https://files.slack.com/') ? 'upload' : url.split('/api/')[1] ?? url;
    const custom = responses(method, calls);
    if (custom instanceof Response) return custom;
    if (custom) return new Response(JSON.stringify(custom));
    if (method === 'auth.test') return new Response(JSON.stringify({ ok: true, team_id: 'T123456', user_id: 'U123456' }));
    if (method === 'files.getUploadURLExternal') { upload++; return new Response(JSON.stringify({ ok: true, upload_url: `https://files.slack.com/upload/v1/u${upload}`, file_id: `F${upload}` })); }
    if (method === 'upload') return new Response('OK');
    if (method === 'files.completeUploadExternal') return new Response(JSON.stringify({ ok: true, files: [{ id: 'F1' }, { id: 'F2' }] }));
    if (method === 'files.info') return new Response(JSON.stringify({ ok: true, file: { shares: { public: { C123456: [{ ts: '1700000009.000001', thread_ts: ids.threadId }] } } } }));
    return new Response(JSON.stringify({ ok: false }));
  });
  vi.stubGlobal('fetch', fetch);
  return { calls, fetch };
}
const form = (body: unknown) => new URLSearchParams(String(body));

test('Slack sends the files and the text as one reply in the bound thread', async () => {
  const { calls } = page();
  const target = await slackProbe(ids);
  const result = await slackSendFiles({ target, text: '報告です', files: [file('報告.pdf', 'pdf!'), file('log.txt', 'log')] });
  expect(result).toEqual({ messageId: '1700000009.000001' });
  const methods = calls.map(c => (c.url.startsWith('https://files.slack.com/') ? 'upload' : c.url.split('/api/')[1]));
  expect(methods.filter(m => m !== 'auth.test')).toEqual([
    'files.getUploadURLExternal', 'upload', 'files.getUploadURLExternal', 'upload', 'files.completeUploadExternal', 'files.info',
  ]);
  const first = form(calls.find(c => c.url.endsWith('files.getUploadURLExternal'))?.body);
  expect([first.get('filename'), first.get('length')]).toEqual(['報告.pdf', '4']);
  const uploaded = calls.find(c => c.url.startsWith('https://files.slack.com/'))?.body;
  expect(uploaded instanceof Blob ? await uploaded.text() : null).toBe('pdf!');
  const complete = form(calls.find(c => c.url.endsWith('files.completeUploadExternal'))?.body);
  expect(JSON.parse(complete.get('files') ?? '[]')).toEqual([{ id: 'F1', title: '報告.pdf' }, { id: 'F2', title: 'log.txt' }]);
  expect([complete.get('channel_id'), complete.get('thread_ts'), complete.get('initial_comment')]).toEqual(['C123456', ids.threadId, '報告です']);
});

test('empty text sends files without a comment; the file id stands in when the reply ts is not visible yet', async () => {
  const { calls } = page(method => (method === 'files.info' ? { ok: true, file: { shares: {} } } : undefined));
  const target = await slackProbe(ids);
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  const sending = slackSendFiles({ target, text: '', files: [file('a.txt', 'a')] });
  for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(500);
  expect(await sending).toEqual({ messageId: 'F1' });
  vi.useRealTimers();
  expect(form(calls.find(c => c.url.endsWith('files.completeUploadExternal'))?.body).has('initial_comment')).toBe(false);
});

test('failures before the files are shared are UPLOAD_FAILED; after, the outcome is unknown and nothing is retried', async () => {
  let target = await (async () => { page(); return slackProbe(ids); })();
  page(method => (method === 'upload' ? new Response('no', { status: 500 }) : undefined));
  await expect(slackSendFiles({ target, text: 'x', files: [file('a.txt', 'a')] })).rejects.toThrow('UPLOAD_FAILED');
  page(method => (method === 'files.getUploadURLExternal' ? { ok: true, upload_url: 'https://evil.example/u', file_id: 'F1' } : undefined));
  await expect(slackSendFiles({ target, text: 'x', files: [file('a.txt', 'a')] })).rejects.toThrow('UPLOAD_FAILED');
  page();
  await expect(slackSendFiles({ target, text: 'x', files: [{ ...file('a.txt', 'a'), sha256: '0'.repeat(64) }] })).rejects.toThrow('UPLOAD_FAILED');
  const { calls } = page(method => (method === 'files.completeUploadExternal' ? new Response('gateway', { status: 502 }) : undefined));
  target = await slackProbe(ids);
  await expect(slackSendFiles({ target, text: 'x', files: [file('a.txt', 'a')] })).rejects.toThrow('OUTCOME_UNKNOWN');
  expect(calls.filter(c => c.url.endsWith('files.completeUploadExternal'))).toHaveLength(1);
  page();
  await expect(slackSendFiles({ target: { ...target, accountId: 'UOTHER' }, text: 'x', files: [file('a.txt', 'a')] })).rejects.toThrow('TARGET_MISMATCH');
});

test('the files tools exist for Slack, and the schema refuses more than 10 files', async () => {
  page();
  const target = await slackProbe(ids);
  expect(await slackFilesReady({ target, limit: 1 })).toEqual({ ready: true });
  expect(slackPlugin.tools.map(t => t.name)).toEqual(expect.arrayContaining(['send_files', 'files_ready']));
  expect(sendFilesSchema.safeParse({ target, text: '', files: Array.from({ length: 11 }, () => file('a', 'a')) }).success).toBe(false);
  expect(sendFilesSchema.safeParse({ target, text: '', files: [] }).success).toBe(false);
});

test('past the Mac app deadline the uploaded files are not shared, so nothing is posted', async () => {
  const { calls } = page();
  const target = await slackProbe(ids);
  await expect(slackSendFiles({ target, text: 'x', files: [file('a.txt', 'a')] }, { expiresAt: Date.now() + 1000 })).rejects.toThrow('UPLOAD_FAILED');
  expect(calls.some(c => c.url.endsWith('files.completeUploadExternal'))).toBe(false);
});
