import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createPendingSends, type PendingSendsOptions } from '../src/pending-sends.cjs';
import { ATTACHMENT_MAX_BYTES, createAttachments, type PendingAttachment } from '../src/attachments.cjs';
import { target } from './provider-harness.cjs';
import type { DispatchCall, DispatchResult } from '../src/provider-dispatch.cjs';
import type { ManagementEvent } from '../src/types.cjs';
const call = (sessionId = 's1', text = '下書き', provider: 'slack' | 'x' = 'slack'): DispatchCall => ({
  binding: { sessionId, target: { ...target, provider }, tabId: 7 },
  operationId: 'llm-operation',
  toolName: provider === 'x' ? 'x__open_composer' : 'slack__send_message',
  arguments: { text },
});
function harness(result: () => Promise<DispatchResult> = async () => ({ ok: true, value: { content: [] } }), saveKnowledge?: PendingSendsOptions['saveKnowledge']) {
  const calls: DispatchCall[] = [], events: ManagementEvent[] = [];
  let id = 0, file = 0;
  const attachments = createAttachments({ newId: () => 'file-' + ++file });
  const pending = createPendingSends({
    dispatch: c => { calls.push(c); return result(); },
    emit: event => { events.push(event); },
    now: () => 42,
    newId: () => 'send-' + ++id,
    attachments,
    ...(saveKnowledge ? { saveKnowledge } : {}),
  });
  return { pending, calls, events, attachments };
}
test('offer returns waiting and emits pending-send', () => {
  const h = harness();
  const send = h.pending.offer(call(), 'slack');
  assert.deepEqual(send, { sendId: 'send-1', sessionId: 's1', provider: 'slack', toolName: 'slack__send_message', text: '下書き', maxLength: 40000, state: 'waiting', createdAt: 42, attachments: [], maxAttachments: 10, maxAttachmentBytes: ATTACHMENT_MAX_BYTES });
  assert.deepEqual(h.events, [{ type: 'pending-send', sessionId: 's1', send }]);
  assert.deepEqual(h.pending.list(), [send]);
  assert.equal(h.pending.offer(call('s2', 'x', 'x'), 'x')?.maxLength, 4000);
});
test('a second offer in the same session replaces the first', async () => {
  const h = harness();
  const first = h.pending.offer(call('s1', 'one'), 'slack');
  const second = h.pending.offer(call('s1', 'two'), 'slack');
  assert.notEqual(first?.sendId, second?.sendId);
  assert.deepEqual(h.pending.list().map(send => send.text), ['two']);
  assert.deepEqual(await h.pending.confirm('s1', first?.sendId ?? '', 'one'), { ok: false, code: 'NOT_FOUND' });
  assert.equal(h.calls.length, 0);
});
test('confirm dispatches once with edited text', async () => {
  const h = harness();
  const send = h.pending.offer(call(), 'slack');
  const result = await h.pending.confirm('s1', send?.sendId ?? '', '直した本文');
  assert.equal(result.ok, true);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0]?.arguments.text, '直した本文');
  assert.equal(h.calls[0]?.operationId, send?.sendId);
  assert.deepEqual(h.pending.list(), []);
  assert.deepEqual(h.events.slice(-2), [
    { type: 'pending-send', sessionId: 's1', send: null },
    { type: 'send-result', sessionId: 's1', sendId: 'send-1', ok: true, code: null },
  ]);
});
test('double confirm does not double send', async () => {
  let settle: (result: DispatchResult) => void = () => {};
  const h = harness(() => new Promise(resolve => { settle = resolve; }));
  const send = h.pending.offer(call(), 'slack');
  const first = h.pending.confirm('s1', send?.sendId ?? '', '本文');
  assert.equal(h.pending.list()[0]?.state, 'sending');
  assert.deepEqual(await h.pending.confirm('s1', send?.sendId ?? '', '本文'), { ok: false, code: 'ALREADY_SENDING' });
  settle({ ok: false, code: 'OUTCOME_UNKNOWN' });
  assert.deepEqual(await first, { ok: false, code: 'OUTCOME_UNKNOWN' });
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.events.at(-1), { type: 'send-result', sessionId: 's1', sendId: 'send-1', ok: false, code: 'OUTCOME_UNKNOWN' });
});
test('cancel during sending is rejected', async () => {
  let settle: (result: DispatchResult) => void = () => {};
  const h = harness(() => new Promise(resolve => { settle = resolve; }));
  const waiting = h.pending.offer(call('s2'), 'slack');
  assert.equal(h.pending.cancel('s2', waiting?.sendId ?? ''), true);
  assert.deepEqual(h.events.at(-1), { type: 'pending-send', sessionId: 's2', send: null });
  const send = h.pending.offer(call(), 'slack');
  const sending = h.pending.confirm('s1', send?.sendId ?? '', '本文');
  assert.equal(h.pending.cancel('s1', send?.sendId ?? ''), false);
  assert.equal(h.pending.offer(call('s1', 'later'), 'slack'), null);
  settle({ ok: true, value: { content: [] } });
  assert.equal((await sending).ok, true);
});
test('discard on session end drops waiting send', async () => {
  let settle: (result: DispatchResult) => void = () => {};
  const h = harness(() => new Promise(resolve => { settle = resolve; }));
  const send = h.pending.offer(call(), 'slack');
  h.pending.discard('s1');
  assert.deepEqual(h.pending.list(), []);
  assert.deepEqual(h.events.at(-1), { type: 'pending-send', sessionId: 's1', send: null });
  assert.deepEqual(await h.pending.confirm('s1', send?.sendId ?? '', '本文'), { ok: false, code: 'NOT_FOUND' });
  // A send already under way is finished and recorded, not discarded.
  const started = h.pending.offer(call('s2'), 'slack');
  const sending = h.pending.confirm('s2', started?.sendId ?? '', '本文');
  h.pending.discard('s2');
  settle({ ok: true, value: { content: [] } });
  assert.equal((await sending).ok, true);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.events.at(-1), { type: 'send-result', sessionId: 's2', sendId: 'send-2', ok: true, code: null });
});
test('text over the provider limit is rejected before dispatch', async () => {
  const h = harness();
  const send = h.pending.offer(call('s1', 'x', 'x'), 'x');
  assert.deepEqual(await h.pending.confirm('s1', send?.sendId ?? '', 'あ'.repeat(4001)), { ok: false, code: 'TEXT_TOO_LONG' });
  assert.deepEqual(await h.pending.confirm('s1', send?.sendId ?? '', ''), { ok: false, code: 'TEXT_EMPTY' });
  assert.equal(h.calls.length, 0);
  assert.equal(h.pending.list()[0]?.state, 'waiting');
});

function files(...contents: string[]) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'noscratch-pending-')));
  return contents.map((content, index) => {
    const file = path.join(dir, `f${index}.txt`);
    fs.writeFileSync(file, content);
    return file;
  });
}
const view = ({ sha256: _sha, ...rest }: PendingAttachment) => rest;
test('an offer can carry the LLM attachments, and the user adds and removes files before sending', async () => {
  const h = harness();
  const [llmFile, userFile, other] = files('llm', 'user!', 'other');
  const llm = await h.attachments.inspect(llmFile ?? '', 'llm', path.dirname(llmFile ?? ''));
  const send = h.pending.offer(call(), 'slack', [llm]);
  assert.deepEqual(send?.attachments, [view(llm)]);
  assert.deepEqual(await h.pending.attach('s1', send?.sendId ?? '', [userFile ?? '', userFile ?? '', other ?? '']), { ok: true });
  const added = h.pending.list()[0]?.attachments ?? [];
  assert.deepEqual(added.map(a => [a.name, a.source]), [['f0.txt', 'llm'], ['f1.txt', 'user'], ['f2.txt', 'user']]);
  assert.deepEqual(h.pending.detach('s1', send?.sendId ?? '', added[2]?.attachmentId ?? ''), { ok: true });
  assert.deepEqual(h.events.at(-1), { type: 'pending-send', sessionId: 's1', send: h.pending.list()[0] });
  const ids = (h.pending.list()[0]?.attachments ?? []).map(a => a.attachmentId);
  // Attachments the user did not see are never sent.
  assert.deepEqual(await h.pending.confirm('s1', send?.sendId ?? '', '本文', ids.slice(0, 1)), { ok: false, code: 'ATTACHMENTS_CHANGED' });
  assert.equal((await h.pending.confirm('s1', send?.sendId ?? '', '', ids)).ok, true);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0]?.toolName, 'slack__send_files');
  assert.deepEqual(h.calls[0]?.arguments, { text: '', files: [
    { name: 'f0.txt', size: 3, sha256: llm.sha256 },
    { name: 'f1.txt', size: 5, sha256: (await h.attachments.inspect(userFile ?? '', 'user', null)).sha256 },
  ] });
  assert.deepEqual(h.calls[0]?.payload, { data: [Buffer.from('llm').toString('base64'), Buffer.from('user!').toString('base64')] });
});
test('a file changed after it was attached is not sent', async () => {
  const h = harness();
  const [file] = files('before');
  const send = h.pending.offer(call(), 'slack');
  await h.pending.attach('s1', send?.sendId ?? '', [file ?? '']);
  fs.writeFileSync(file ?? '', 'after');
  const ids = (h.pending.list()[0]?.attachments ?? []).map(a => a.attachmentId);
  assert.deepEqual(await h.pending.confirm('s1', send?.sendId ?? '', '本文', ids), { ok: false, code: 'ATTACHMENT_CHANGED' });
  assert.equal(h.calls.length, 0);
  assert.equal(h.pending.list()[0]?.state, 'waiting');
});
test('attachments are refused for services that cannot send them, over the limits, and while sending', async () => {
  const h = harness();
  const [file] = files('x');
  const x = h.pending.offer(call('s2', 'post', 'x'), 'x');
  assert.equal(x?.maxAttachments, 0);
  assert.deepEqual(await h.pending.attach('s2', x?.sendId ?? '', [file ?? '']), { ok: false, code: 'ATTACHMENT_UNSUPPORTED' });
  const send = h.pending.offer(call(), 'slack');
  const many = files(...Array.from({ length: 11 }, (_, i) => String(i)));
  assert.deepEqual(await h.pending.attach('s1', send?.sendId ?? '', many), { ok: false, code: 'ATTACHMENT_TOO_MANY' });
  assert.deepEqual(await h.pending.attach('s1', send?.sendId ?? '', ['relative.txt']), { ok: false, code: 'ATTACHMENT_NOT_FOUND' });
  assert.deepEqual(h.pending.list()[0]?.attachments, []);
  assert.deepEqual(h.pending.detach('s1', send?.sendId ?? '', 'nope'), { ok: false, code: 'NOT_FOUND' });
  assert.deepEqual(await h.pending.confirm('s1', send?.sendId ?? '', '', []), { ok: false, code: 'TEXT_EMPTY' });
});
test('a file send that certainly sent nothing keeps the panel, the edited text and the files for another try', async () => {
  const answers: DispatchResult[] = [{ ok: false, code: 'EXTENSION_UPDATE_REQUIRED' }, { ok: false, code: 'UPLOAD_FAILED' }, { ok: true, value: { content: [] } }];
  const h = harness(async () => answers.shift() ?? { ok: false, code: 'OUTCOME_UNKNOWN' });
  const [a] = files('a');
  h.pending.offer(call(), 'slack');
  assert.deepEqual(await h.pending.attach('s1', 'send-1', [a ?? '']), { ok: true });
  assert.deepEqual(await h.pending.confirm('s1', 'send-1', '直した本文', ['file-1']), { ok: false, code: 'EXTENSION_UPDATE_REQUIRED' });
  const kept = h.pending.list()[0];
  assert.equal(kept?.state, 'waiting');
  assert.equal(kept?.text, '直した本文');
  assert.deepEqual(kept?.attachments.map(file => file.attachmentId), ['file-1']);
  assert.deepEqual(await h.pending.confirm('s1', 'send-1', '直した本文', ['file-1']), { ok: false, code: 'UPLOAD_FAILED' });
  assert.equal(h.pending.list().length, 1);
  assert.equal((await h.pending.confirm('s1', 'send-1', '直した本文', ['file-1'])).ok, true);
  assert.equal(h.pending.list().length, 0);
  // Each try is its own ledger operation, so a finished failure is never replayed.
  assert.deepEqual(h.calls.map(c => c.operationId), ['send-1', 'send-1-r1', 'send-1-r2']);
  assert.deepEqual(h.events.filter(e => e.type === 'send-result').map(e => e.type === 'send-result' ? e.code : null), ['EXTENSION_UPDATE_REQUIRED', 'UPLOAD_FAILED', null]);
});
test('an unknown outcome of a file send drops the panel and is never tried again', async () => {
  const h = harness(async () => ({ ok: false, code: 'OUTCOME_UNKNOWN' }));
  const [a] = files('a');
  h.pending.offer(call(), 'slack');
  await h.pending.attach('s1', 'send-1', [a ?? '']);
  assert.deepEqual(await h.pending.confirm('s1', 'send-1', 'x', ['file-1']), { ok: false, code: 'OUTCOME_UNKNOWN' });
  assert.equal(h.pending.list().length, 0);
});
test('the same file added through a link is one attachment; an unreadable file says so', async () => {
  const h = harness();
  const [a] = files('a');
  const link = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'noscratch-link-'))), 'same.txt');
  fs.symlinkSync(a ?? '', link);
  h.pending.offer(call(), 'slack');
  assert.deepEqual(await h.pending.attach('s1', 'send-1', [a ?? '', link]), { ok: true });
  assert.equal(h.pending.list()[0]?.attachments.length, 1);
  const [locked] = files('secret');
  fs.chmodSync(locked ?? '', 0o000);
  try {
    assert.deepEqual(await h.pending.attach('s1', 'send-1', [locked ?? '']), { ok: false, code: 'ATTACHMENT_NOT_READABLE' });
  } finally { fs.chmodSync(locked ?? '', 0o600); }
});
test('a waiting send is saved without file bytes and comes back after a restart with the same send id', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-restore-'));
  try {
    const file = path.join(dir, 'report.txt');
    fs.writeFileSync(file, 'report');
    const before = harness();
    const offered = before.pending.offer(call('s1', '送る本文'), 'slack');
    assert.ok(offered);
    assert.deepEqual(await before.pending.attach('s1', offered.sendId, [file]), { ok: true });
    const saved = before.pending.saved('s1');
    assert.ok(saved);
    assert.equal(saved.sendId, offered.sendId);
    assert.equal(saved.text, '送る本文');
    assert.equal(saved.files[0]?.path, fs.realpathSync(file));
    assert.match(saved.files[0]?.sha256 ?? '', /^[a-f0-9]{64}$/);
    assert.equal(JSON.stringify(saved).includes('report"'), false);
    const after = harness();
    const restored = after.pending.restore({ sessionId: 's1', target, tabId: 9 }, saved);
    assert.equal(restored.sendId, offered.sendId);
    assert.equal(restored.state, 'waiting');
    assert.equal(restored.attachments.length, 1);
    assert.deepEqual(after.events.at(-1), { type: 'pending-send', sessionId: 's1', send: restored });
    const ids = restored.attachments.map(a => a.attachmentId);
    assert.equal((await after.pending.confirm('s1', restored.sendId, '送る本文', ids)).ok, true);
    assert.equal(after.calls[0]?.operationId, offered.sendId);
    assert.equal(after.calls[0]?.binding.tabId, 9);
    assert.equal(after.calls[0]?.toolName, 'slack__send_files');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test('a send under way is not saved', async () => {
  let finish: (result: DispatchResult) => void = () => {};
  const h = harness(() => new Promise(resolve => { finish = resolve; }));
  const send = h.pending.offer(call(), 'slack');
  assert.ok(send);
  const confirming = h.pending.confirm('s1', send.sendId, '下書き');
  assert.equal(h.pending.saved('s1'), null);
  finish({ ok: true, value: { content: [] } });
  await confirming;
  assert.equal(h.pending.saved('s1'), null);
});
test('a send holds off an update from the moment 送信 is pressed, and a send pressed during an update keeps waiting', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-update-'));
  try {
    const file = path.join(dir, 'report.txt');
    fs.writeFileSync(file, 'report');
    let held = 0, updating = false, release: () => void = () => {};
    const reading = new Promise<void>(resolve => { release = resolve; });
    const attachments = createAttachments({ newId: () => 'file-1' });
    const pending = createPendingSends({
      dispatch: async () => ({ ok: true, value: { content: [] } }), emit() {}, now: () => 1, newId: () => 'send-1',
      attachments: { ...attachments, readVerified: async item => { await reading; return attachments.readVerified(item); } },
      beginWork: () => { if (updating) throw Object.assign(Error('Runtime update is pending'), { code: 'UPDATE_PENDING' }); held++; return () => { held--; }; },
    });
    const send = pending.offer(call(), 'slack');
    assert.ok(send);
    assert.deepEqual(await pending.attach('s1', send.sendId, [file]), { ok: true });
    const ids = pending.list()[0]?.attachments.map(a => a.attachmentId) ?? [];
    const confirming = pending.confirm('s1', send.sendId, '下書き', ids);
    assert.equal(held, 1, 'reading the files already holds the update');
    release();
    assert.equal((await confirming).ok, true);
    assert.equal(held, 0);
    const second = pending.offer(call(), 'slack');
    assert.ok(second);
    updating = true;
    assert.deepEqual(await pending.confirm('s1', second.sendId, '下書き'), { ok: false, code: 'UPDATE_PENDING' });
    assert.equal(pending.list()[0]?.state, 'waiting');
    assert.equal(pending.saved('s1')?.sendId, second.sendId);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test('the LLM operation id is not saved, so an odd one cannot break saving', () => {
  const h = harness();
  const send = h.pending.offer({ ...call(), operationId: 'x'.repeat(500) }, 'slack');
  assert.ok(send);
  assert.equal(Object.hasOwn(h.pending.saved('s1') ?? {}, 'operationId'), false);
});

const knowledgeCall = (text = '見出し\n要点'): DispatchCall => ({ binding: { sessionId: 'k1', target, tabId: 7 }, operationId: 'o', toolName: 'knowledge__save', arguments: { text } });
test('a waiting knowledge save takes up to 32000 characters, no files, and saves instead of sending', async () => {
  const saves: [string, string][] = [];
  let created = true;
  const h = harness(undefined, async (sessionId, text) => { saves.push([sessionId, text]); return { ok: true, created }; });
  const file = { attachmentId: 'f', name: 'a.txt', path: '/tmp/a.txt', size: 1, sha256: 'a'.repeat(64), source: 'llm' as const };
  const send = h.pending.offer(knowledgeCall(), 'slack', [file]);
  assert.equal(send?.maxLength, 32000);
  assert.equal(send?.maxAttachments, 0);
  assert.deepEqual(send?.attachments, []);
  assert.deepEqual(await h.pending.confirm('k1', send?.sendId ?? '', 'x'.repeat(32001)), { ok: false, code: 'TEXT_TOO_LONG' });
  assert.equal((await h.pending.confirm('k1', send?.sendId ?? '', '直した本文')).ok, true);
  assert.deepEqual(saves, [['k1', '直した本文']]);
  assert.equal(h.calls.length, 0, 'nothing goes to the browser');
  assert.deepEqual(h.events.at(-1), { type: 'send-result', sessionId: 'k1', sendId: send?.sendId, ok: true, code: null });
  created = false;
  const again = h.pending.offer(knowledgeCall(), 'slack');
  await h.pending.confirm('k1', again?.sendId ?? '', '同じ本文');
  assert.deepEqual(h.events.at(-1), { type: 'send-result', sessionId: 'k1', sendId: again?.sendId, ok: true, code: 'KNOWLEDGE_EXISTS' });
  assert.deepEqual(h.pending.list(), []);
});
test('a failed knowledge save reports its code, and a restored one keeps the knowledge limit', async () => {
  const h = harness(undefined, async () => ({ ok: false, code: 'KNOWLEDGE_FULL' }));
  const send = h.pending.offer(knowledgeCall(), 'slack');
  assert.deepEqual(await h.pending.confirm('k1', send?.sendId ?? '', '本文'), { ok: false, code: 'KNOWLEDGE_FULL' });
  assert.deepEqual(h.events.at(-1), { type: 'send-result', sessionId: 'k1', sendId: send?.sendId, ok: false, code: 'KNOWLEDGE_FULL' });
  const restored = h.pending.restore({ sessionId: 'k2', target, tabId: 7 }, { sendId: 's', provider: 'slack', toolName: 'knowledge__save', text: '本文', createdAt: 1, attempt: 0, files: [] });
  assert.equal(restored.maxLength, 32000);
  assert.equal(restored.maxAttachments, 0);
  const none = harness();
  const offered = none.pending.offer(knowledgeCall(), 'slack');
  assert.deepEqual(await none.pending.confirm('k1', offered?.sendId ?? '', '本文'), { ok: false, code: 'KNOWLEDGE_UNAVAILABLE' });
  assert.equal(none.calls.length, 0);
});
