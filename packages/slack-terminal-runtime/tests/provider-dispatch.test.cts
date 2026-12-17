import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { z } from 'zod';
import { upstream, binding, supervised } from './provider-harness.cjs';
import { createProviderDispatcher, type DispatchCall, type DispatchResult } from '../src/provider-dispatch.cjs';
import { createOperationLedger, type LedgerResult, type OperationLedger } from '../src/operation-ledger.cjs';
import { replyPrompt } from '../src/replies.cjs';
import type { ReplyContext } from '../src/types.cjs';
// The harness is a provider double without lifecycle; delegate lazily so tests may swap its connect.
const codeOf = (result: DispatchResult | LedgerResult): unknown => ('code' in result ? result.code : undefined);
const beginCode = (begun: ReturnType<OperationLedger['begin']>): unknown => (begun.fresh ? undefined : begun.result.code);
const CatalogSchema = z.looseObject({ properties: z.looseObject({ limit: z.looseObject({ maximum: z.number() }) }) });
async function setup(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-ledger-'));
  const supervisor = await upstream();
  t.after(async () => {
    await supervisor.disconnect();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const ledger = createOperationLedger({ profile: dir });
  return { supervisor, ledger, dir, dispatcher: createProviderDispatcher({ supervisor: supervised(supervisor), ledger }) };
}
const send = (overrides: Partial<DispatchCall> = {}): DispatchCall => ({
  binding,
  toolName: 'slack__send_message',
  operationId: 'operation-1',
  arguments: { text: 'reply' },
  ...overrides,
});
test('persist before effect; accepted mutation disconnect is unknown and never replayed, including restart', async t => {
  const h = await setup(t);
  let accepted = () => {};
  const pending = new Promise<void>(r => (accepted = r));
  h.supervisor.setHandler(async call => {
    if (call.name.endsWith('inspect_context'))
      return { content: [{ type: 'text', text: JSON.stringify((({ connectionId: _connectionId, ...x }) => x)(binding.target)) }] };
    assert.match(fs.readFileSync(path.join(h.dir, 'operations.json'), 'utf8'), /inflight/);
    accepted();
    return new Promise<never>(() => {});
  });
  const result = h.dispatcher.dispatch(send());
  await pending;
  await h.supervisor.disconnect();
  assert.equal(codeOf(await result), 'OUTCOME_UNKNOWN');
  await h.supervisor.restart();
  assert.equal(codeOf(await h.dispatcher.dispatch(send())), 'OUTCOME_UNKNOWN');
  const restored = createOperationLedger({ profile: h.dir });
  assert.equal(
    codeOf(await createProviderDispatcher({ supervisor: supervised(h.supervisor), ledger: restored }).dispatch(send())),
    'OUTCOME_UNKNOWN',
  );
  assert.equal(h.supervisor.calls.filter(x => x.name.endsWith('send_message')).length, 1);
});
test('reject foreign profile/account/tab routing and unavailable capabilities before dispatch', async t => {
  const h = await setup(t);
  for (const key of ['connectionId', 'accountId'])
    assert.equal(
      codeOf(
        await h.dispatcher.dispatch(
          send({ arguments: { text: 'reply', target: { ...binding.target, [key]: 'other' } } }),
        ),
      ),
      'TARGET_MISMATCH',
    );
  assert.equal(
    codeOf(
      await h.dispatcher.dispatch(
        send({ arguments: { text: 'reply', __slackTerminal: { tabId: 7, connectionId: 'profile-B' } } }),
      ),
    ),
    'TARGET_MISMATCH',
  );
  assert.equal(codeOf(await h.dispatcher.dispatch(send({ toolName: 'gmail__send_message' }))), 'CAPABILITY_UNAVAILABLE');
  assert.equal(
    codeOf(await h.dispatcher.dispatch(send({ arguments: { text: 'reply', attachments: ['file'] } }))),
    'CAPABILITY_UNAVAILABLE',
  );
  assert.equal(h.supervisor.calls.length, 0);
});
test('old generation response ignored; fresh generation read works without replacing caller', async t => {
  const h = await setup(t);
  let release = () => {}, started = () => {};
  const start = new Promise<void>(r => (started = r));
  h.supervisor.setHandler(async call => {
    if (call.name.endsWith('inspect_context'))
      return { content: [{ type: 'text', text: JSON.stringify((({ connectionId: _connectionId, ...x }) => x)(binding.target)) }] };
    started();
    await new Promise<void>(r => (release = r));
    return { content: [{ type: 'text', text: '{}' }] };
  });
  const read = () => h.dispatcher.dispatch({ binding, toolName: 'slack__read_thread', arguments: {} });
  const pending = read();
  await start;
  await h.supervisor.restart();
  release();
  assert.equal(codeOf(await pending), 'NOT_READY');
  h.supervisor.setHandler(null);
  assert.equal((await read()).ok, true);
});
test('ledger recovers inflight and rejects reused operation with different intent', async t => {
  const h = await setup(t);
  h.ledger.begin({ operationId: 'crashed', binding, toolName: 'slack__send_message', arguments: { text: 'one' } });
  const restored = createOperationLedger({ profile: h.dir });
  assert.equal(
    beginCode(restored.begin({ operationId: 'crashed', binding, toolName: 'slack__send_message', arguments: { text: 'one' } })),
    'OUTCOME_UNKNOWN',
  );
  assert.equal(
    beginCode(restored.begin({ operationId: 'crashed', binding, toolName: 'slack__send_message', arguments: { text: 'two' } })),
    'TARGET_MISMATCH',
  );
});
test('reply prompt uses bound schema, sends through the bound tool and fixes Gmail recipients to reply-all', () => {
  const base = { workspaceId: 'T123456', workspaceName: 'Fixture', channelId: 'C123456', messageTs: '1710000000.000001', threadTs: '1710000000.000001', messages: [], completeness: 'complete' as const, note: '' };
  const contexts: Record<'slack' | 'chatwork' | 'gmail', ReplyContext> = {
    slack: base,
    chatwork: { ...base, provider: 'chatwork', channelId: 'C123456' },
    gmail: { ...base, provider: 'gmail', channelId: 'C123456', accountEmail: 'fixture@example.invalid', sourceUrl: 'https://mail.google.com/fixture', subject: 'Fixture' },
  };
  for (const provider of ['slack', 'chatwork', 'gmail'] as const) {
    const prompt = replyPrompt(contexts[provider]);
    assert.doesNotMatch(prompt, /browser_list_connections|plugin_list_tabs|opentabs CLI|upload_file|dry_run/);
    assert.match(prompt, /operationId/);
    assert.match(prompt, /text/);
    assert.match(prompt, new RegExp(`${provider}__send_message`));
    assert.match(prompt, /knowledge__search/);
    assert.doesNotMatch(prompt, /Gmailの送信・下書き保存は未対応/);
    if (provider === 'gmail') assert.match(prompt, /全員に返信/);
    else assert.doesNotMatch(prompt, /全員に返信/);
  }
});
test('account revalidation prevents effects and mutations time out to durable unknown', async t => {
  const h = await setup(t);
  h.supervisor.setHandler(async () => ({
    content: [{ type: 'text', text: JSON.stringify({ ...binding.target, accountId: 'other' }) }],
  }));
  assert.equal(codeOf(await h.dispatcher.dispatch(send())), 'TARGET_MISMATCH');
  assert.equal(h.supervisor.calls.length, 1);
  h.supervisor.setHandler(async call =>
    call.name.endsWith('inspect_context')
      ? { content: [{ type: 'text', text: JSON.stringify((({ connectionId: _connectionId, ...x }) => x)(binding.target)) }] }
      : new Promise<never>(() => {}),
  );
  const dispatcher = createProviderDispatcher({ supervisor: supervised(h.supervisor), ledger: h.ledger, timeoutMs: 20 });
  assert.equal(codeOf(await dispatcher.dispatch(send())), 'OUTCOME_UNKNOWN');
  assert.equal(codeOf(await dispatcher.dispatch(send())), 'OUTCOME_UNKNOWN');
  assert.equal(h.supervisor.calls.filter(c => c.name.endsWith('send_message')).length, 1);
});
test('a Gmail-bound send dispatches gmail__send_message once through the ledger', async t => {
  const h = await setup(t);
  const bound = { ...binding, target: { ...binding.target, provider: 'gmail' as const } };
  h.supervisor.setTools(['gmail__inspect_context', 'gmail__send_message']);
  h.supervisor.setHandler(async call =>
    call.name.endsWith('inspect_context')
      ? { content: [{ type: 'text', text: JSON.stringify((({ connectionId: _connectionId, ...x }) => x)(bound.target)) }] }
      : { content: [{ type: 'text', text: JSON.stringify({ messageId: 'msg-a:r2084' }) }] },
  );
  const result = await h.dispatcher.dispatch(send({ binding: bound, toolName: 'gmail__send_message' }));
  assert.equal(result.ok, true);
  assert.deepEqual(await h.dispatcher.dispatch(send({ binding: bound, toolName: 'gmail__send_message' })), result);
  assert.equal(h.supervisor.calls.filter(c => c.name === 'gmail__send_message').length, 1);
});
test('successful mutation receipt reuses result without a second effect and intent conflicts fail', async t => {
  const h = await setup(t);
  const first = await h.dispatcher.dispatch(send());
  assert.equal(first.ok, true);
  assert.deepEqual(await h.dispatcher.dispatch(send()), first);
  assert.equal(codeOf(await h.dispatcher.dispatch(send({ arguments: { text: 'changed' } }))), 'TARGET_MISMATCH');
  assert.equal(h.supervisor.calls.filter(c => c.name.endsWith('send_message')).length, 1);
});
test('catalog and dispatch enforce provider-specific read limits and pagination', async t => {
  const h = await setup(t);
  for (const provider of ['slack', 'chatwork', 'gmail'] as const) {
    const bound = { ...binding, target: { ...binding.target, provider } };
    const toolName = provider === 'slack' ? 'slack__read_thread' : `${provider}__read_messages`;
    h.supervisor.setTools([toolName]);
    const [tool] = await h.dispatcher.catalog(bound);
    const schema = CatalogSchema.parse(tool.inputSchema);
    assert.equal(schema.properties.limit.maximum, provider === 'slack' ? 1000 : 100);
    assert.equal(Object.hasOwn(schema.properties, 'cursor'), provider === 'slack');
    if (provider !== 'slack')
      for (const args of [{ limit: 101 }, { cursor: 'unsupported' }])
        assert.equal(
          codeOf(await h.dispatcher.dispatch({ binding: bound, toolName, arguments: args })),
          'CAPABILITY_UNAVAILABLE',
        );
  }
  assert.equal(h.supervisor.calls.length, 0, 'unsupported limits and pagination never reach provider probes');
});
test('explicit capability errors survive read/probe results and thrown failures, while ambiguous mutations stay unknown', async t => {
  const h = await setup(t);
  const error = { isError: true, content: [{ type: 'text' as const, text: 'CAPABILITY_UNAVAILABLE' }] };
  const identity = {
    content: [{ type: 'text' as const, text: JSON.stringify((({ connectionId: _connectionId, ...rest }) => rest)(binding.target)) }],
  };
  const read = () => h.dispatcher.dispatch({ binding, toolName: 'slack__read_thread', arguments: {} });
  h.supervisor.setHandler(async call => (call.name.endsWith('inspect_context') ? identity : error));
  assert.equal(codeOf(await read()), 'CAPABILITY_UNAVAILABLE');
  assert.equal(codeOf(await h.dispatcher.dispatch(send())), 'OUTCOME_UNKNOWN');
  h.supervisor.setHandler(async () => error);
  assert.equal(codeOf(await read()), 'CAPABILITY_UNAVAILABLE');
  h.supervisor.setHandler(async () => ({
    ...error,
    content: [{ type: 'text', text: 'Tool dispatch error: CAPABILITY_UNAVAILABLE' }],
  }));
  assert.equal(codeOf(await read()), 'CAPABILITY_UNAVAILABLE');
  const connect = h.supervisor.connect;
  h.supervisor.connect = async () => {
    throw Object.assign(Error('Unavailable provider feature'), { code: 'CAPABILITY_UNAVAILABLE' });
  };
  assert.equal(codeOf(await read()), 'CAPABILITY_UNAVAILABLE');
  h.supervisor.connect = connect;
});
test('receipt admission failure is recorded as known unsent, while other mutation errors remain unknown', async t => {
  const h = await setup(t);
  h.supervisor.setHandler(async call => {
    if (call.name.endsWith('inspect_context'))
      return { content: [{ type: 'text', text: JSON.stringify((({ connectionId: _connectionId, ...x }) => x)(binding.target)) }] };
    return { isError: true, content: [{ type: 'text', text: call.arguments?.text === 'reply' ? 'RECEIPT_STORAGE_UNAVAILABLE' : 'NOT_READY' }] };
  });
  assert.equal(codeOf(await h.dispatcher.dispatch(send())), 'RECEIPT_STORAGE_UNAVAILABLE');
  assert.equal(codeOf(await h.dispatcher.dispatch(send())), 'RECEIPT_STORAGE_UNAVAILABLE');
  assert.equal(codeOf(await h.dispatcher.dispatch(send({operationId:'operation-2',arguments:{text:'other'}}))), 'OUTCOME_UNKNOWN');
});
const probeAnswer = () => ({ content: [{ type: 'text' as const, text: JSON.stringify((({ connectionId: _connectionId, ...x }) => x)(binding.target)) }] });
const filesCall = (overrides: Partial<DispatchCall> = {}): DispatchCall => send({
  toolName: 'slack__send_files',
  operationId: 'send-files-1',
  arguments: { text: '報告', files: [{ name: 'a.pdf', size: 3, sha256: 'a'.repeat(64) }] },
  payload: { data: ['YWJj'] },
  ...overrides,
});
test('a file send checks the extension, then sends the bytes outside the ledger digest', async t => {
  const h = await setup(t);
  h.supervisor.setHandler(async call => {
    if (call.name.endsWith('inspect_context')) return probeAnswer();
    if (call.name === 'slack__files_ready') return { content: [{ type: 'text', text: JSON.stringify({ ready: true }) }] };
    return { content: [{ type: 'text', text: JSON.stringify({ messageId: '1700000009.000001' }) }] };
  });
  assert.equal((await h.dispatcher.dispatch(filesCall())).ok, true);
  const names = h.supervisor.calls.map(c => c.name);
  assert.deepEqual(names, ['slack__inspect_context', 'slack__files_ready', 'slack__send_files']);
  const sent = h.supervisor.calls.at(-1)?.arguments ?? {};
  assert.deepEqual(sent.files, [{ name: 'a.pdf', size: 3, sha256: 'a'.repeat(64), data: 'YWJj' }]);
  assert.equal(sent.text, '報告');
  assert.doesNotMatch(fs.readFileSync(path.join(h.dir, 'operations.json'), 'utf8'), /YWJj/);
  // Same operation with other bytes is the same intent: the ledger answers, nothing is sent again.
  assert.equal((await h.dispatcher.dispatch(filesCall({ payload: { data: ['ZGVm'] } }))).ok, true);
  assert.equal(h.supervisor.calls.filter(c => c.name === 'slack__send_files').length, 1);
});
test('an extension that cannot send files stops before the ledger; upload failures are not unknown outcomes', async t => {
  const h = await setup(t);
  let ready = false, upload = 'UPLOAD_FAILED';
  h.supervisor.setHandler(async call => {
    if (call.name.endsWith('inspect_context')) return probeAnswer();
    if (call.name === 'slack__files_ready') return ready ? { content: [{ type: 'text', text: '{"ready":true}' }] } : { isError: true, content: [{ type: 'text', text: 'CAPABILITY_UNAVAILABLE' }] };
    return { isError: true, content: [{ type: 'text', text: upload }] };
  });
  assert.equal(codeOf(await h.dispatcher.dispatch(filesCall())), 'EXTENSION_UPDATE_REQUIRED');
  assert.equal(h.supervisor.calls.filter(c => c.name === 'slack__send_files').length, 0);
  assert.equal(fs.existsSync(path.join(h.dir, 'operations.json')) ? fs.readFileSync(path.join(h.dir, 'operations.json'), 'utf8').includes('inflight') : false, false);
  ready = true;
  assert.equal(codeOf(await h.dispatcher.dispatch(filesCall({ operationId: 'send-files-2' }))), 'UPLOAD_FAILED');
  upload = 'PROVIDER_READ_FAILED';
  assert.equal(codeOf(await h.dispatcher.dispatch(filesCall({ operationId: 'send-files-3' }))), 'OUTCOME_UNKNOWN');
});
test('file sends need matching bytes for every file, and other tools refuse a payload', async t => {
  const h = await setup(t);
  assert.equal(codeOf(await h.dispatcher.dispatch(filesCall({ payload: undefined }))), 'CAPABILITY_UNAVAILABLE');
  assert.equal(codeOf(await h.dispatcher.dispatch(filesCall({ payload: { data: ['YWJj', 'ZGVm'] } }))), 'CAPABILITY_UNAVAILABLE');
  assert.equal(codeOf(await h.dispatcher.dispatch(send({ payload: { data: ['YWJj'] } }))), 'CAPABILITY_UNAVAILABLE');
  assert.equal(h.supervisor.calls.length, 0);
});
test('the Slack send tool offers attachments to the LLM; file tools stay out of its catalog', async t => {
  const h = await setup(t);
  const catalog = await h.dispatcher.catalog(binding);
  assert.deepEqual(catalog.map(tool => tool.name).sort(), ['slack__read_thread', 'slack__send_message']);
  const sendTool = catalog.find(tool => tool.name === 'slack__send_message');
  assert.match(JSON.stringify(sendTool?.inputSchema), /"attachments"/);
  assert.equal(h.dispatcher.classify(binding, 'slack__send_files'), null);
});
test('a refused ready check says what the person or page answered, not that the extension is old', async t => {
  const h = await setup(t);
  let answer = 'APPROVAL_EXPIRED';
  h.supervisor.setHandler(async call => {
    if (call.name.endsWith('inspect_context')) return probeAnswer();
    return { isError: true, content: [{ type: 'text', text: answer }] };
  });
  for (const code of ['APPROVAL_EXPIRED', 'PERMISSION_DENIED', 'PERMISSION_OFF', 'TARGET_MISMATCH']) {
    answer = code;
    assert.equal(codeOf(await h.dispatcher.dispatch(filesCall({ operationId: 'ready-' + code.toLowerCase().replace(/_/g, '-') }))), code);
  }
  answer = 'Tool dispatch error: Unknown tool';
  assert.equal(codeOf(await h.dispatcher.dispatch(filesCall({ operationId: 'ready-old' }))), 'EXTENSION_UPDATE_REQUIRED');
  assert.equal(h.supervisor.calls.filter(c => c.name === 'slack__send_files').length, 0);
});
