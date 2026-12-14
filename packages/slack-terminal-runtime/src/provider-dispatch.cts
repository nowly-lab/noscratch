import { z } from 'zod';
import manifest from '@slack-terminal/providers/manifest';
import { BoundTarget } from './reply-contracts.cjs';
import { equalTarget } from './reply-bindings.cjs';
import { ATTACHMENT_MAX_BYTES, ATTACHMENT_MAX_FILES, attachmentsSupported } from './attachments.cjs';
import { firstText, type ConnectableSupervisor, type ToolCallOptions, type ToolResult } from './provider-client.cjs';
import type { LedgerCall, LedgerResult, OperationLedger } from './operation-ledger.cjs';
import type { BoundTarget as BoundTargetValue } from './types.cjs';
const { tools } = manifest;
type ManifestTool = (typeof tools)[number];
export type DispatchFailure = { ok: false; code: string };
export type DispatchResult = DispatchFailure | { ok: true; value: ToolResult } | LedgerResult;
export type DispatchBinding = { sessionId: string; target: Readonly<BoundTargetValue>; tabId: number };
// payload joins the tool arguments only when the tool is called; it is never part of the
// ledger's intent digest (file bytes stay out of the operation record).
// payload carries file bytes (base64), outside the operation ledger's digest.
export type DispatchCall = { binding: DispatchBinding; operationId?: unknown; toolName: string; arguments: Record<string, unknown>; payload?: { data: string[] } };
export type CatalogTool = { name: string; description: string; inputSchema: z.core.JSONSchema.JSONSchema };
export type ToolKind = 'mutation' | 'read';
export type ProviderDispatcher = {
  classify(binding: { target: { provider: string } }, toolName: string): ToolKind | null;
  dispatch(call: DispatchCall, options?: { signal?: AbortSignal; onprogress?: ToolCallOptions['onprogress'] }): Promise<DispatchResult>;
  catalog(binding: { target: { provider: string } }): Promise<CatalogTool[]>;
};
const failure = (code: string): DispatchFailure => ({ ok: false, code });
const operationId = z.string().regex(/^[A-Za-z0-9-]{1,128}$/);
const read = z.strictObject({
  limit: z.number().int().min(1).max(1000).default(100),
  cursor: z.string().max(4096).optional(),
});
const boundedRead = z.strictObject({ limit: z.number().int().min(1).max(100).default(100) });
// The most characters one send may carry; X posts are shorter than messages and
// Teams rejects messages near 28 KB, so Teams keeps a margin below it.
export const sendLimit = (provider: string): number => (provider === 'x' ? 4000 : provider === 'teams' ? 20000 : 40000);
const send = z.strictObject({ text: z.string().min(1).max(sendLimit('slack')) });
const xSend = z.strictObject({ text: z.string().min(1).max(sendLimit('x')) });
const teamsSend = z.strictObject({ text: z.string().min(1).max(sendLimit('teams')) });
const sendFor = (provider: string) => (provider === 'x' ? xSend : provider === 'teams' ? teamsSend : send);
// reply tools are the LLM's; attachment tools are reached only from a send the user
// confirmed in the Mac app (pending-sends), never from the LLM gateway.
const replyTools = tools.filter(tool => tool.purpose === 'reply');
const dispatchTools = tools.filter(tool => tool.purpose === 'reply' || tool.purpose === 'attachment');
const ATTACHMENT_TIMEOUT_MS = 120000;
const fileEntry = z.strictObject({ name: z.string().min(1).max(255), size: z.number().int().positive().max(ATTACHMENT_MAX_BYTES), sha256: z.string().regex(/^[a-f0-9]{64}$/) });
const sendFiles = z.strictObject({ text: z.string().max(sendLimit('slack')), files: z.array(fileEntry).min(1).max(ATTACHMENT_MAX_FILES) });
const payloadSchema = z.strictObject({ data: z.array(z.string().min(1)).min(1).max(ATTACHMENT_MAX_FILES) });
// Paths the LLM names in send_message; the gateway checks them against the reply folder.
const llmAttachments = z.array(z.string().min(1).max(4096)).max(ATTACHMENT_MAX_FILES).optional()
  .describe('Files to attach: paths inside your reply folder (relative or absolute). Hidden files are refused. At most 10 files, 25 MB in total.');
const schemaFor = (tool: ManifestTool) =>
  tool.purpose === 'attachment'
    ? (tool.classification === 'mutation' ? sendFiles : boundedRead)
    : tool.classification === 'mutation' ? sendFor(tool.provider) : tool.provider === 'slack' ? read : boundedRead;
// The tool that tells whether the connected extension can send files (older ones cannot).
const readyTool = (provider: string) => dispatchTools.find(tool => tool.provider === provider && tool.purpose === 'attachment' && tool.classification === 'read');
const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
// What the person or the page answered to the file ready check; anything else means an extension without file sends.
const readyRefusals = ['PERMISSION_DENIED', 'PERMISSION_OFF', 'APPROVAL_EXPIRED', 'TARGET_MISMATCH'];
const failureCode = (value: unknown, fallback: string): string => {
  const code = typeof value === 'string' ? value.replace(/^Tool dispatch error: /, '') : field(value, 'code') || field(value, 'message');
  return typeof code === 'string' && ['CAPABILITY_UNAVAILABLE', 'TARGET_MISMATCH', 'NOT_READY', 'RECEIPT_STORAGE_UNAVAILABLE', 'EXTENSION_UPDATE_REQUIRED'].includes(code) ? code : fallback;
};
type FileWithData = z.infer<typeof fileEntry> & { data: string };
const withData = (args: object, data: string[]): FileWithData[] => {
  const listed = z.array(fileEntry).parse(Reflect.get(args, 'files'));
  if (listed.length !== data.length) throw Error('CAPABILITY_UNAVAILABLE');
  return listed.map((file, index) => ({ ...file, data: data[index] ?? '' }));
};
const resultFailure = (result: ToolResult, fallback: string) =>
  failureCode(firstText(result), fallback);

export function createProviderDispatcher({ supervisor, ledger, timeoutMs = 30000 }: { supervisor: ConnectableSupervisor; ledger: OperationLedger; timeoutMs?: number }): ProviderDispatcher {
  const current = (generation: string) => {
    const status = supervisor.status();
    return status.state === 'ready' && status.generation === generation;
  };
  async function catalog(binding: { target: { provider: string } }): Promise<CatalogTool[]> {
    const { client, generation } = await supervisor.connect();
    const available = await client.listTools();
    if (!current(generation)) throw Error('NOT_READY');
    return replyTools
      .filter(tool => tool.provider === binding.target.provider && available.tools.some(t => t.name === tool.toolName))
      .map(tool => ({
        name: tool.toolName,
        description: `${tool.classification === 'mutation' ? 'Send only after explicit user instruction. Reuse operationId for retries; unknown outcomes must never be resent.' : 'Read the fixed reply target.'} ${tool.classification === 'mutation' && attachmentsSupported(tool.provider) ? 'Files can be attached with attachments (reading attachments is unsupported).' : 'Attachments unsupported.'}`,
        inputSchema: z.toJSONSchema(
          tool.classification === 'mutation'
            ? sendFor(tool.provider).extend({ operationId, ...(attachmentsSupported(tool.provider) ? { attachments: llmAttachments } : {}) })
            : schemaFor(tool),
        ),
      }));
  }
  async function dispatch(call: DispatchCall, { signal, onprogress }: { signal?: AbortSignal; onprogress?: ToolCallOptions['onprogress'] } = {}): Promise<DispatchResult> {
    const { binding, toolName } = call;
    const tool = dispatchTools.find(t => t.toolName === toolName && t.provider === binding.target.provider);
    if (!tool) return failure('CAPABILITY_UNAVAILABLE');
    if (!BoundTarget.safeParse(binding.target).success || !Number.isSafeInteger(binding.tabId) || binding.tabId <= 0)
      return failure('TARGET_MISMATCH');
    const args = { ...call.arguments };
    if (Object.hasOwn(args, '__slackTerminal') || Object.hasOwn(args, 'connectionId') || Object.hasOwn(args, 'tabId'))
      return failure('TARGET_MISMATCH');
    if (args.target !== undefined) {
      if (!BoundTarget.safeParse(args.target).success || !equalTarget(args.target, binding.target))
        return failure('TARGET_MISMATCH');
      delete args.target;
    }
    const parsed = schemaFor(tool).safeParse(args);
    if (!parsed.success) return failure('CAPABILITY_UNAVAILABLE');
    const files = tool.purpose === 'attachment' && tool.classification === 'mutation';
    const payload = files ? payloadSchema.safeParse(call.payload) : null;
    if (payload && !payload.success) return failure('CAPABILITY_UNAVAILABLE');
    if (!files && call.payload !== undefined) return failure('CAPABILITY_UNAVAILABLE');
    let fileArgs: { files: FileWithData[] } | null = null;
    if (payload?.success) {
      try { fileArgs = { files: withData(parsed.data, payload.data.data) }; }
      catch { return failure('CAPABILITY_UNAVAILABLE'); }
    }
    const limit = files ? Math.max(timeoutMs, ATTACHMENT_TIMEOUT_MS) : timeoutMs;
    const mutation = tool.classification === 'mutation';
    if (mutation && !operationId.safeParse(call.operationId).success) return failure('CAPABILITY_UNAVAILABLE');
    const intent: LedgerCall = { ...call, arguments: parsed.data };
    if (mutation) {
      const existing = ledger.lookup(intent);
      if (existing) return existing;
    }
    let accepted = false,
      unsubscribe = () => {},
      timer: ReturnType<typeof setTimeout> | undefined,
      abortListener: (() => void) | undefined;
    const controller = new AbortController();
    try {
      const { client, generation } = await supervisor.connect();
      if (!current(generation)) return failure('NOT_READY');
      const available = await client.listTools();
      if (!available.tools.some(t => t.name === toolName)) return failure('CAPABILITY_UNAVAILABLE');
      const { connectionId, ...target } = binding.target;
      const route = { connectionId, tabId: binding.tabId, generation };
      const cancelled = new Promise<never>((_, reject) => {
        const stop = () => {
          controller.abort();
          reject(Error('NOT_READY'));
        };
        unsubscribe = supervisor.subscribeStatus(() => {
          if (!current(generation)) stop();
        });
        timer = setTimeout(stop, limit);
        abortListener = stop;
        signal?.addEventListener('abort', stop, { once: true });
        if (signal?.aborted || !current(generation)) stop();
      });
      const perform = async (): Promise<DispatchResult> => {
        const probe = await client.callTool(
          {
            name: `${target.provider}__inspect_context`,
            arguments: {
              conversationId: target.conversationId,
              threadId: target.threadId,
              messageId: target.messageId,
              __slackTerminal: route,
            },
          },
          undefined,
          { signal: controller.signal, timeout: limit },
        );
        if (probe.isError) throw Error(resultFailure(probe, 'TARGET_MISMATCH'));
        const identity: unknown = JSON.parse(firstText(probe) || 'null');
        const fields = typeof identity === 'object' && identity !== null ? identity : {};
        if (!equalTarget({ ...fields, connectionId }, binding.target)) throw Error('TARGET_MISMATCH');
        if (controller.signal.aborted || !current(generation)) throw Error('NOT_READY');
        if (files) {
          // An extension from before file sends cannot take them: stop before the ledger, nothing was sent.
          const ready = readyTool(target.provider);
          const answer = ready
            ? await client.callTool(
                { name: ready.toolName, arguments: { limit: 1, target, __slackTerminal: route } },
                undefined,
                { signal: controller.signal, timeout: limit },
              ).catch(() => null)
            : null;
          if (!answer) throw Error('EXTENSION_UPDATE_REQUIRED');
          if (answer.isError) {
            const refused = (firstText(answer) ?? '').replace(/^Tool dispatch error: /, '');
            throw Error(readyRefusals.includes(refused) ? refused : 'EXTENSION_UPDATE_REQUIRED');
          }
          if (controller.signal.aborted || !current(generation)) throw Error('NOT_READY');
        }
        if (mutation) {
          const entry = ledger.begin(intent);
          if (!entry.fresh) return entry.result;
          accepted = true;
        }
        const value = await client.callTool(
          { name: toolName, arguments: { ...parsed.data, ...fileArgs, target, __slackTerminal: route } },
          undefined,
          { signal: controller.signal, timeout: limit, maxTotalTimeout: limit, onprogress },
        );
        if (!current(generation) || controller.signal.aborted) throw Error('NOT_READY');
        if (value.isError) {
          const code = resultFailure(value, mutation ? 'OUTCOME_UNKNOWN' : 'NOT_READY');
          // UPLOAD_FAILED: the page stopped before sharing the files, so nothing was sent.
          if (files && firstText(value) === 'UPLOAD_FAILED') return failure('UPLOAD_FAILED');
          return failure(mutation && code !== 'RECEIPT_STORAGE_UNAVAILABLE' ? 'OUTCOME_UNKNOWN' : code);
        }
        return { ok: true, value };
      };
      const result = await Promise.race([perform(), cancelled]);
      return accepted ? ledger.finish(intent, result) : result;
    } catch (error) {
      const refused = error instanceof Error && readyRefusals.includes(error.message) ? error.message : null;
      const result = failure(accepted ? 'OUTCOME_UNKNOWN' : refused ?? failureCode(error, 'NOT_READY'));
      if (accepted) {
        try {
          return ledger.finish(intent, result);
        } catch {
          return failure('OUTCOME_UNKNOWN');
        }
      }
      return result;
    } finally {
      unsubscribe();
      clearTimeout(timer);
      if (abortListener) signal?.removeEventListener('abort', abortListener);
    }
  }
  function classify(binding: { target: { provider: string } }, toolName: string): ToolKind | null {
    const tool = replyTools.find(t => t.toolName === toolName && t.provider === binding.target.provider);
    return tool ? (tool.classification === 'mutation' ? 'mutation' : 'read') : null;
  }
  return { classify, dispatch, catalog };
}
