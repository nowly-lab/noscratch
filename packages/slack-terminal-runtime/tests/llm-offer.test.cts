import { test } from 'node:test';
import assert from 'node:assert/strict';
import { offerLlmCall, sendToolFor, type LlmOfferInput } from '../src/llm-offer.cjs';
import { target } from './provider-harness.cjs';
import type { DispatchCall } from '../src/provider-dispatch.cjs';
import type { PendingAttachment } from '../src/attachments.cjs';

type Offered = { call: DispatchCall; provider: string; files: PendingAttachment[] };
const harness = (provider: 'slack' | 'x' | 'gmail' = 'slack', { busy = false } = {}) => {
  const offered: Offered[] = [];
  const input = (over: Partial<LlmOfferInput>): LlmOfferInput => ({
    binding: { sessionId: 's1', target: { ...target, provider }, tabId: 7 },
    operationId: 'op-1',
    toolName: sendToolFor(provider),
    args: { text: '本文' },
    writing: false,
    kind: 'mutation',
    pending: {
      offer(call, p, files = []) {
        if (busy) return null;
        offered.push({ call, provider: p, files });
        return { sendId: 'x', sessionId: call.binding.sessionId, provider: p, toolName: call.toolName, text: '', maxLength: 1, state: 'waiting', createdAt: 0, attachments: [], maxAttachments: 0, maxAttachmentBytes: 0 };
      },
    },
    attachments: {
      async inspect(file) {
        if (file.startsWith('.')) throw Error('HIDDEN');
        return { attachmentId: 'a', name: file, path: '/w/' + file, size: 3, sha256: 'h', source: 'llm' };
      },
      checkLimits: list => (list.length > 1 ? 'TOO_MANY' : null),
    },
    replyFolder: '/w',
    ...over,
  });
  return { offered, input };
};

test('each service has one send tool; X opens its composer instead', () => {
  assert.equal(sendToolFor('slack'), 'slack__send_message');
  assert.equal(sendToolFor('gmail'), 'gmail__send_message');
  assert.equal(sendToolFor('x'), 'x__open_composer');
});

test('a send goes to the confirmation panel with the same call the MCP tool makes', async () => {
  const { offered, input } = harness();
  assert.deepEqual(await offerLlmCall(input({ args: { text: '本文', attachments: ['a.txt'] } })), { ok: true, status: 'AWAITING_USER_CONFIRMATION' });
  assert.equal(offered.length, 1);
  assert.deepEqual(offered[0]?.call.arguments, { text: '本文' });
  assert.equal(offered[0]?.call.toolName, 'slack__send_message');
  assert.equal(offered[0]?.call.operationId, 'op-1');
  assert.deepEqual(offered[0]?.files.map(file => file.name), ['a.txt']);
});

test('sends that cannot go are refused with the code the MCP tool returns', async () => {
  const { offered, input } = harness();
  assert.deepEqual(await offerLlmCall(input({ args: { text: '' } })), { ok: false, code: 'CAPABILITY_UNAVAILABLE' });
  assert.deepEqual(await offerLlmCall(input({ kind: null })), { ok: false, code: 'CAPABILITY_UNAVAILABLE' });
  // A knowledge conversation has no send at all.
  assert.deepEqual(await offerLlmCall(input({ writing: true })), { ok: false, code: 'CAPABILITY_UNAVAILABLE' });
  assert.deepEqual(await offerLlmCall(input({ args: { text: '本文', attachments: ['.env'] } })), { ok: false, code: 'ATTACHMENT_HIDDEN', file: '.env' });
  assert.deepEqual(await offerLlmCall(input({ args: { text: '本文', attachments: ['a', 'b'] } })), { ok: false, code: 'ATTACHMENT_TOO_MANY', file: '' });
  assert.equal(offered.length, 0);
  const gmail = harness('gmail');
  assert.deepEqual(await offerLlmCall(gmail.input({ args: { text: '本文', attachments: ['a'] } })), { ok: false, code: 'ATTACHMENT_UNSUPPORTED' });
  const busy = harness('slack', { busy: true });
  assert.deepEqual(await offerLlmCall(busy.input({})), { ok: false, code: 'ALREADY_SENDING' });
});

test('a knowledge draft goes to the save panel only from a knowledge conversation', async () => {
  const { offered, input } = harness();
  const save = { toolName: 'knowledge__save', kind: null, args: { text: '見出し\n要点' } } as const;
  assert.deepEqual(await offerLlmCall(input({ ...save, writing: true })), { ok: true, status: 'AWAITING_KNOWLEDGE_SAVE' });
  assert.deepEqual(offered[0]?.call.arguments, { text: '見出し\n要点' });
  assert.deepEqual(await offerLlmCall(input({ ...save, writing: false })), { ok: false, code: 'CAPABILITY_UNAVAILABLE' });
  assert.deepEqual(await offerLlmCall(input({ ...save, writing: true, args: { text: '  ' } })), { ok: false, code: 'INVALID_REQUEST' });
  assert.deepEqual(await offerLlmCall(input({ ...save, writing: true, args: { text: 'x'.repeat(32001) } })), { ok: false, code: 'INVALID_REQUEST' });
  assert.equal(offered.length, 1);
});
