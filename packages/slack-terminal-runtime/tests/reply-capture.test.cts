import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { createReplyCapture } from '../src/reply-capture.cjs';
import { makeRuntime } from './fixtures/runtime.cjs';
import { bridgeRequest, type BridgeCommand } from '../src/bridge-client.cjs';
import { createNativeHost } from '../src/native-host.cjs';
import { upstream } from './provider-harness.cjs';
import type { CaptureRegistration } from '../src/reply-bindings.cjs';
import type { ConnectionRegistration, ProviderSupervisor } from '../src/provider-client.cjs';
import type { ServiceDescriptor } from '../src/descriptor.cjs';
function defined<T>(value: T | null | undefined, what: string): T { if (value === null || value === undefined) throw Error('Missing ' + what); return value; }
// Native host and bridge replies are untrusted wire data; validate the fields each step reads.
const Bootstrap = z.looseObject({ endpoint: z.string(), publicKey: z.string(), connectionId: z.string(), deviceToken: z.string(), secret: z.string(), generation: z.string() });
type Bootstrap = z.infer<typeof Bootstrap>;
const Capture = z.looseObject({ captureId: z.string() });
const SessionReply = z.looseObject({ id: z.string(), generation: z.string() });
const Routing = z.looseObject({ __slackTerminal: z.looseObject({ connectionId: z.string(), tabId: z.number(), generation: z.string() }) });
const connectable = async () => {
  const h = await upstream();
  return { ...h, start: async () => {}, stop: () => h.disconnect() };
};
const context = {
  workspaceId: 'T123456',
  workspaceName: 'Test',
  channelId: 'C123456',
  threadTs: '1234567890.123456',
  messageTs: '1234567890.123456',
  messages: [{ ts: '1234567890.123456', author: 'a', text: 'hello' }],
  completeness: 'complete',
  note: '',
};
function harness() {
  let now = 1000,
    account = 'A',
    calls: CaptureRegistration[] = [];
  const owner = createReplyCapture({
    now: () => now,
    bindings: { registerCapture: value => (calls.push(value), 'ref') },
    probe: async ({ connectionId, ...s }) => ({
      target: {
        provider: s.provider,
        connectionId,
        workspaceId: context.workspaceId,
        accountId: account,
        conversationId: s.conversationId,
        threadId: s.threadId,
        messageId: s.messageId,
      },
    }),
  });
  return { owner, calls, time: (n: number) => (now = n), account: (a: string) => (account = a) };
}
test('capture uses authenticated connection and provider account, keeps tab private', async () => {
  const h = harness();
  const c = await h.owner.capture({ principal: 'profile-a', connectionId: 'connection-a', tabId: 7, context });
  assert.deepEqual(Object.keys(c).sort(), ['captureId', 'expiresAt']);
  assert.equal(h.calls[0].target.accountId, 'A');
  assert.equal(h.calls[0].tabId, 7);
  const value = await h.owner.resolve({ captureId: c.captureId, principal: 'profile-a', context });
  assert.equal(value.target.connectionId, 'connection-a');
  assert.equal(value.credentialRef, 'ref');
  assert.equal(value.tabId,7,'reuse route comes from authenticated capture, never page context');
  await assert.rejects(h.owner.resolve({ captureId: c.captureId, principal: 'profile-a', context }), {
    code: 'CAPTURE_USED',
  });
});
test('same workspace/tab in different profiles cannot exchange captures', async () => {
  const h = harness();
  const a = await h.owner.capture({ principal: 'profile-a', connectionId: 'connection-a', tabId: 7, context });
  h.account('B');
  const b = await h.owner.capture({ principal: 'profile-b', connectionId: 'connection-b', tabId: 7, context });
  await assert.rejects(h.owner.resolve({ captureId: a.captureId, principal: 'profile-b', context }), {
    code: 'TARGET_MISMATCH',
  });
  assert.equal(
    (await h.owner.resolve({ captureId: b.captureId, principal: 'profile-b', context })).target.accountId,
    'B',
  );
  await assert.rejects(h.owner.resolve({ captureId: a.captureId, principal: 'profile-a', context }), {
    code: 'TARGET_MISMATCH',
  });
});
test('account switch before spawn and exact five minute expiry fail closed', async () => {
  const h = harness();
  const a = await h.owner.capture({ principal: 'a', connectionId: 'ca', tabId: 7, context });
  h.account('B');
  await assert.rejects(h.owner.resolve({ captureId: a.captureId, principal: 'a', context }), {
    code: 'TARGET_MISMATCH',
  });
  const b = await h.owner.capture({ principal: 'a', connectionId: 'ca', tabId: 7, context });
  h.time(b.expiresAt);
  await assert.rejects(h.owner.resolve({ captureId: b.captureId, principal: 'a', context }), {
    code: 'CAPTURE_EXPIRED',
  });
});
test('page profile/account claims and changed selection are rejected', async () => {
  const h = harness();
  await assert.rejects(
    h.owner.capture({
      principal: 'a',
      connectionId: 'ca',
      tabId: 7,
      context: { ...context, connectionId: 'forged', accountId: 'forged' },
    }),
  );
  const a = await h.owner.capture({ principal: 'a', connectionId: 'ca', tabId: 7, context });
  await assert.rejects(
    h.owner.resolve({ captureId: a.captureId, principal: 'a', context: { ...context, channelId: 'C999999' } }),
    { code: 'TARGET_MISMATCH' },
  );
});
test('real encrypted native bootstrap, background capture and panel reply share server principal across restart', async t => {
  const base = await connectable();
  let account = 'A',
    ready = true;
  const registered = new Map<string, string>(),
    registrations: { connectionId: string; secret: string; generation: string }[] = [];
  const provider: ProviderSupervisor & typeof base = { ...base, registerConnection: async (identity): Promise<ConnectionRegistration> => {
    registered.set(identity.connectionId, identity.secret);
    registrations.push({ ...identity, generation: base.status().generation });
    return {
      connectionId: identity.connectionId,
      generation: base.status().generation,
      wsUrl: 'ws://127.0.0.1:12345/ws',
    };
  } };
  provider.setHandler(async ({ name, arguments: args }) => {
    if (!ready || !registered.has(Routing.parse(args).__slackTerminal.connectionId)) throw Error('NOT_READY');
    assert.ok([7, 9].includes(Routing.parse(args).__slackTerminal.tabId), "probe runs only in the original or the reopened tab");
    assert.equal(Routing.parse(args).__slackTerminal.generation, provider.status().generation);
    assert.equal(name, 'slack__inspect_context');
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            provider: 'slack',
            workspaceId: context.workspaceId,
            accountId: account,
            conversationId: context.channelId,
            threadId: context.threadTs,
            messageId: context.messageTs,
          }),
        },
      ],
    };
  });
  const rt = await makeRuntime({
    providerFactory: () => provider,
    management: { token: 'm'.repeat(64), status: () => descriptor, async stop() {} },
  });
  t.after(() => rt.cleanup());
  const descriptor: ServiceDescriptor = await rt.start();
  const native = createNativeHost({
    profile: rt.profile,
    ensureService: async () => descriptor,
    request: (d, c) => bridgeRequest(d, c, { managementToken: 'm'.repeat(64) }),
  });
  const a = Bootstrap.parse(await native({ type: 'connect', protocolVersion: 2 })),
    b = Bootstrap.parse(await native({ type: 'connect', protocolVersion: 2 }));
  assert.notEqual(a.connectionId, b.connectionId);
  assert.notEqual(a.deviceToken, a.secret);
  assert.equal('managementToken' in a, false);
  const background = (bootstrap: Bootstrap, command: BridgeCommand) =>
    bridgeRequest(bootstrap, command, { backgroundToken: bootstrap.secret, connectionId: bootstrap.connectionId });
  const panel = (bootstrap: Bootstrap, command: BridgeCommand) => bridgeRequest(bootstrap, command, { deviceToken: bootstrap.deviceToken });
  const start = (captureId: string) => ({
    op: 'reply-start',
    appId: rt.instanceId,
    requestId: randomUUID(),
    issuedAt: 0,
    captureId,
    context,
  });
  const capture = Capture.parse(await background(a, { op: 'reply-capture', tabId: 7, context }));
  await assert.rejects(panel(b, start(capture.captureId)), { code: 'TARGET_MISMATCH' });
  assert.equal(rt.liveOwnedChildren(), 0);
  await assert.rejects(panel(a, { op: 'reply-capture', tabId: 7, context }));
  const command = start(capture.captureId);
  const session = SessionReply.parse(await panel(a, command));
  assert.equal(rt.liveOwnedChildren(), 1);
  assert.equal(SessionReply.parse(await panel(a, command)).id, session.id);
  const resume = {op:'reply-resume',tabId:7,sessionId:session.id,generation:session.generation};
  assert.equal(SessionReply.parse(await background(a,resume)).id,session.id,'resume returns only an existing authenticated session');
  assert.equal(rt.liveOwnedChildren(),1,'resume never starts another worker');
  assert.equal(await background(b,resume),null,'other browser principal cannot discover a session');
  assert.equal(await background(a,{...resume,tabId:8}),null,'old tab route cannot silently rebind');
  assert.equal(await background(a,{...resume,generation:'stale'}),null);
  await assert.rejects(panel(a,resume),'inline resume is a background-only query');

  // reply-rebind: move the binding to a reopened tab only after the target is re-verified there.
  const rebind = {op:'reply-rebind',sessionId:session.id,generation:session.generation,fromTabId:7,toTabId:9};
  await assert.rejects(panel(a,rebind),'rebind is a background-only command');
  assert.equal(await background(b,rebind),null,'other browser principal cannot rebind');
  account = 'B';
  await assert.rejects(background(a,rebind),{code:'TARGET_MISMATCH'},'a different account in the reopened tab is refused');
  assert.equal(rt.manager.replyBinding(session.id)?.tabId,7,'a refused rebind keeps the old binding');
  account = 'A';
  assert.equal(SessionReply.parse(await background(a,rebind)).id,session.id,'same target in the reopened tab rebinds');
  assert.equal(rt.manager.replyBinding(session.id)?.tabId,9,'provider tools now route to the reopened tab');
  assert.equal(await background(a,resume),null,'the closed tab no longer resumes');
  assert.equal(SessionReply.parse(await background(a,{...resume,tabId:9})).id,session.id);
  assert.equal(rt.liveOwnedChildren(),1,'rebind never starts another worker');
  SessionReply.parse(await background(a,{...rebind,fromTabId:9,toTabId:7}));

  const switched = Capture.parse(await background(a, { op: 'reply-capture', tabId: 7, context }));
  account = 'B';
  await assert.rejects(background(a,resume),{code:'TARGET_MISMATCH'},'resume revalidates current account');
  await assert.rejects(panel(a, start(switched.captureId)), { code: 'TARGET_MISMATCH' });
  assert.equal(rt.liveOwnedChildren(), 1);
  const before = rt.manager.list()[0].id;
  const oldGeneration = a.generation;
  registered.clear();
  await provider.restart();
  ready = false;
  const refreshed = Bootstrap.parse(await native({
    type: 'connect',
    protocolVersion: 2,
    identity: { connectionId: a.connectionId, secret: a.secret },
  }));
  assert.notEqual(refreshed.generation, oldGeneration);
  assert.equal(refreshed.connectionId, a.connectionId);
  assert.equal(refreshed.deviceToken, a.deviceToken);
  await assert.rejects(background(refreshed, { op: 'reply-capture', tabId: 7, context }));
  ready = true;
  const fresh = Capture.parse(await background(refreshed, { op: 'reply-capture', tabId: 7, context }));
  await panel(refreshed, start(fresh.captureId));
  assert.equal(rt.liveOwnedChildren(), 2);
  assert.ok(rt.manager.list().some(s => s.id === before));
  assert.equal(registrations.length, 3);
  await assert.rejects(
    native({ type: 'connect', protocolVersion: 2, identity: { connectionId: a.connectionId, secret: b.secret } }),
    { code: 'TARGET_MISMATCH' },
  );
});
test('encrypted background capture preserves approval expiry and provider read failures as distinct causes',async t=>{
 const base=await connectable();const provider:ProviderSupervisor&typeof base={...base,registerConnection:async value=>({...value,generation:base.status().generation,wsUrl:'ws://127.0.0.1:123/ws'})};
 let code='APPROVAL_EXPIRED',descriptor:ServiceDescriptor|undefined;provider.setHandler(async()=>({isError:true,content:[{type:'text',text:'Tool dispatch error: '+code}]}));
 const rt=await makeRuntime({providerFactory:()=>provider,management:{token:'m'.repeat(64),status:()=>descriptor,async stop(){}}});t.after(()=>rt.cleanup());descriptor=await rt.start();
 const native=createNativeHost({profile:rt.profile,ensureService:async()=>defined(descriptor,'service descriptor'),request:(d,c)=>bridgeRequest(d,c,{managementToken:'m'.repeat(64)})});const b=Bootstrap.parse(await native({type:'connect',protocolVersion:2}));
 for(code of ['APPROVAL_EXPIRED','PROVIDER_READ_FAILED'])await assert.rejects(bridgeRequest(b,{op:'reply-capture',instanceId:rt.instanceId,tabId:7,context},{backgroundToken:b.secret,connectionId:b.connectionId}),{code});
 assert.equal(rt.liveOwnedChildren(),0);
});
