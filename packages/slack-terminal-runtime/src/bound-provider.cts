import { z } from 'zod';
import { readThread } from './capture-thread.cjs';
import { BoundTarget } from './reply-contracts.cjs';
import { failure } from './descriptor.cjs';
import { firstText, type ConnectableSupervisor, type ToolResult } from './provider-client.cjs';
import type { BoundTarget as BoundTargetValue, ReplyContext } from './types.cjs';
const providerErrors=new Set(['NOT_READY','TARGET_MISMATCH','AUTH_FAILED','CAPABILITY_UNAVAILABLE','APPROVAL_EXPIRED','PERMISSION_OFF','PERMISSION_DENIED','PERMISSION_CANCELLED','PERMISSION_CHANGED','PERMISSION_BUSY','PERMISSION_STORAGE_UNAVAILABLE','PROVIDER_READ_FAILED']);
const selection = z.strictObject({
  conversationId: z.string().min(1),
  threadId: z.string().min(1),
  messageId: z.string().min(1),
});
const route = z.strictObject({
  connectionId: z.string().regex(/^[A-Za-z0-9-]{1,128}$/),
  tabId: z.number().int().positive(),
});
export type ProbeRequest = {
  provider: BoundTargetValue['provider'];
  connectionId: string;
  tabId: number;
  // Validated below; a Slack context may carry a null channel, which is rejected.
  conversationId: string | null;
  threadId: string;
  messageId: string;
};
export type BoundProvider = {
  probe(input: ProbeRequest): Promise<{ target: BoundTargetValue; generation: string }>;
  readThread(input: { target: BoundTargetValue; tabId: number }): Promise<ReplyContext>;
  // Brings the reply's browser tab forward; never opens or reloads anything.
  focusTab(input: { connectionId: string; tabId: number }): Promise<'ok' | 'TAB_CLOSED'>;
};
// Product message to the extension, outside the provider tool manifest.
export const FOCUS_TAB_TOOL = 'product_focus_tab';
function resultValue(result: ToolResult): unknown {
  if (result.isError) {
    const raw=firstText(result)||'',candidate=raw.replace(/^Tool dispatch error: /,''),code=providerErrors.has(candidate)?candidate:'CAPTURE_UNAVAILABLE';
    throw failure(code,code);
  }
  const text = firstText(result);
  if (!text) throw Error('INVALID_PROVIDER_RESULT');
  const value: unknown = JSON.parse(text);
  return value;
}
const ProviderIdentity = z.looseObject({});
export function createBoundProvider({ supervisor }: { supervisor: ConnectableSupervisor }): BoundProvider {
  return {
    async probe({ provider, connectionId, tabId, ...selected }) {
      z.enum(['slack', 'chatwork', 'gmail', 'x', 'teams']).parse(provider);
      selection.parse(selected);
      route.parse({ connectionId, tabId });
      const { client, generation } = await supervisor.connect();
      const value = resultValue(
        await client.callTool({
          name: `${provider}__inspect_context`,
          arguments: { ...selected, __slackTerminal: { connectionId, tabId, generation } },
        }),
      );
      if (supervisor.status().generation !== generation || supervisor.status().state !== 'ready') throw Error('NOT_READY');
      const target = BoundTarget.parse({ ...ProviderIdentity.parse(value), connectionId });
      if (target.provider !== provider || target.conversationId !== selected.conversationId || target.threadId !== selected.threadId || target.messageId !== selected.messageId)
        throw Error('TARGET_MISMATCH');
      return { target, generation };
    },
    async focusTab({ connectionId, tabId }) {
      route.parse({ connectionId, tabId });
      const { client, generation } = await supervisor.connect();
      const result = await client.callTool({ name: FOCUS_TAB_TOOL, arguments: { __slackTerminal: { connectionId, tabId, generation } } });
      if (result.isError && firstText(result) === 'TAB_CLOSED') return 'TAB_CLOSED';
      resultValue(result);
      return 'ok';
    },
    async readThread({ target: raw, tabId }) {
      const target = BoundTarget.parse(raw);
      if (target.provider !== 'slack') throw Error('CAPABILITY_UNAVAILABLE');
      route.parse({ connectionId: target.connectionId, tabId });
      const { client, generation } = await supervisor.connect();
      const { connectionId, ...identity } = target;
      return readThread(
        {
          type: 'read-thread',
          tabId,
          workspaceId: target.workspaceId,
          channelId: target.conversationId,
          threadTs: target.threadId,
          messageTs: target.messageId,
        },
        {
          readPage: async ({ threadId, ...page }) => {
            if (supervisor.status().generation !== generation || supervisor.status().state !== 'ready')
              throw Error('NOT_READY');
            const result = resultValue(
              await client.callTool({
                name: 'slack__read_thread',
                arguments: {
                  target: { ...identity, threadId },
                  ...page,
                  __slackTerminal: { connectionId, tabId, generation },
                },
              }),
            );
            if (supervisor.status().generation !== generation || supervisor.status().state !== 'ready') throw Error('NOT_READY');
            return result;
          },
        },
      );
    },
  };
}
