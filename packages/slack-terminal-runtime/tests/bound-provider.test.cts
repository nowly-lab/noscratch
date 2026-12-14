import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { createBoundProvider } from '../src/bound-provider.cjs';
import { readThread } from '../src/capture-thread.cjs';
import type { ConnectableSupervisor, ToolCall, ToolClient } from '../src/provider-client.cjs';
import type { BoundTarget } from '../src/types.cjs';
// Fakes provide only what each scenario exercises; members the bound provider must not use throw.
const unused = (member: string) => () => { throw Error('Unexpected supervisor ' + member); };
const supervisorOf = (parts: Pick<ConnectableSupervisor, 'connect'> & Partial<ConnectableSupervisor>): ConnectableSupervisor => ({
  start: unused('start'), stop: unused('stop'), status: unused('status'), subscribeStatus: unused('subscribeStatus'), ...parts,
});
const clientOf = (callTool: (call: ToolCall) => ReturnType<ToolClient['callTool']>): ToolClient => ({
  callTool, listTools: unused('listTools'),
});
const TargetArgument = z.looseObject({ target: z.looseObject({ accountId: z.string() }) });
const target: BoundTarget = {
  provider: 'slack',
  connectionId: 'profile',
  workspaceId: 'T000001',
  accountId: 'U000001',
  conversationId: 'C000001',
  threadId: '1720000000.000001',
  messageId: '1720000002.000001',
};
test('probe pins routing outside provider input and validates returned target identity', async () => {
  const calls: ToolCall[] = [];
  const { connectionId, ...identity } = target;
  const provider = createBoundProvider({
    supervisor: supervisorOf({
      status:()=>({state:'ready',generation:'generation'}),
      connect: async () => ({
        generation: 'generation',
        client: clientOf(async (call) => {
            calls.push(call);
            return { content: [{ type: 'text', text: JSON.stringify(identity) }] };
          }),
      }),
    }),
  });
  const result = await provider.probe({
    provider: 'slack',
    connectionId,
    tabId: 42,
    conversationId: target.conversationId,
    threadId: target.threadId,
    messageId: target.messageId,
  });
  assert.deepEqual(result.target, target);
  assert.deepEqual(calls[0].arguments.__slackTerminal, { connectionId, tabId: 42, generation: 'generation' });
  await assert.rejects(
    provider.probe({
      provider: 'slack',
      connectionId,
      tabId: 42,
      conversationId: 'C999999',
      threadId: target.threadId,
      messageId: target.messageId,
    }),
    /TARGET_MISMATCH/,
  );
});
test('bound thread paging does not migrate a pending request across upstream generations; no global fallback', async () => {
  let generation = 'first',
    calls = 0;
  const provider = createBoundProvider({
    supervisor: supervisorOf({
      status: () => ({ state: 'ready', generation }),
      connect: async () => ({
        generation,
        client: clientOf(async (call) => {
            calls++;
            assert.equal(TargetArgument.parse(call.arguments).target.accountId, target.accountId);
            generation = 'second';
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    messages: [{ ts: target.threadId, text: 'root' }],
                    has_more: true,
                    response_metadata: { next_cursor: 'next' },
                  }),
                },
              ],
            };
          }),
      }),
    }),
  });
  await assert.rejects(provider.readThread({ target, tabId: 42 }), /NOT_READY/);
  assert.equal(calls, 1);
  await assert.rejects(
    readThread({
      type: 'read-thread',
      tabId: 42,
      workspaceId: target.workspaceId,
      channelId: target.conversationId,
      threadTs: target.threadId,
      messageTs: target.messageId,
    }),
    /CAPTURE_UNAVAILABLE/,
  );
});
test('late one-page read and probe responses from an old generation are rejected',async()=>{
 let generation='first';const {connectionId,...identity}=target;
 const supervisor=supervisorOf({status:()=>({state:'ready',generation}),connect:async()=>({generation,client:clientOf(async call=>{generation='second';return{content:[{type:'text',text:JSON.stringify(call.name.endsWith('inspect_context')?identity:{messages:[{ts:target.threadId,text:'root'},{ts:target.messageId,text:'selected'}],has_more:false,response_metadata:{next_cursor:''}})}]};})})});
 const provider=createBoundProvider({supervisor});await assert.rejects(provider.probe({provider:'slack',connectionId,tabId:7,conversationId:target.conversationId,threadId:target.threadId,messageId:target.messageId}),/NOT_READY/);generation='first';await assert.rejects(provider.readThread({target,tabId:7}),/NOT_READY/);
});
test('empty provider errors are unavailable rather than retryable readiness; explicit capability errors survive', async () => {
  const cases: [{ type: string; text: string }[], string][] = [[[], 'CAPTURE_UNAVAILABLE'], [[{type:'text',text:'CAPABILITY_UNAVAILABLE'}], 'CAPABILITY_UNAVAILABLE']];
  for (const [content, message] of cases) {
    const provider = createBoundProvider({supervisor:supervisorOf({connect:async()=>({generation:'g',client:clientOf(async()=>({isError:true,content}))})})});
    await assert.rejects(provider.probe({provider:'slack',connectionId:'profile',tabId:7,conversationId:target.conversationId,threadId:target.threadId,messageId:target.messageId}), {message});
  }
});
for(const code of ['APPROVAL_EXPIRED','PERMISSION_OFF','PERMISSION_DENIED','PERMISSION_CANCELLED','PERMISSION_CHANGED','PERMISSION_BUSY','PERMISSION_STORAGE_UNAVAILABLE','PROVIDER_READ_FAILED'])test('probe preserves typed '+code+' instead of reporting local connection failure',async()=>{
 const provider=createBoundProvider({supervisor:supervisorOf({status:()=>({state:'ready',generation:'g'}),connect:async()=>({generation:'g',client:clientOf(async()=>({isError:true,content:[{type:'text',text:'Tool dispatch error: '+code}]}))})})});
 await assert.rejects(provider.probe({provider:'slack',connectionId:'profile',tabId:7,conversationId:'C000001',threadId:'1720000000.000001',messageId:'1720000002.000001'}),{code,message:code});
});
