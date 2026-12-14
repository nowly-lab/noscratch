import type { IncomingMessage, ServerResponse } from 'node:http';
import { Hono } from 'hono';
import { describeRoute } from 'hono-openapi';
import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ToolListChangedNotificationSchema,
  ToolSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { createProviderDispatcher, sendLimit, type DispatchCall, type DispatchResult } from './provider-dispatch.cjs';
import type { PendingSends } from './pending-sends.cjs';
import { attachmentsSupported, type Attachments, type PendingAttachment } from './attachments.cjs';
import type { ConnectableSupervisor, ToolClient } from './provider-client.cjs';
import type { OperationLedger } from './operation-ledger.cjs';
import type { ResolvedBinding } from './reply-bindings.cjs';
import type { Activity } from './types.cjs';
export type GatewayBindings = {
  resolve(token: string): ResolvedBinding | null;
  subscribeRevocation(fn: (token: string) => void): () => void;
  close(): void;
};
export type GatewayPending = Pick<PendingSends, 'offer'>;
export type McpGatewayOptions = {
  supervisor: ConnectableSupervisor;
  // When present, send tools only register a pending send for the Mac app.
  pending?: GatewayPending;
  // Files the LLM names in a send are checked against its reply folder (the session's cwd).
  attachments?: Pick<Attachments, 'inspect' | 'checkLimits'>;
  replyFolder?: (sessionId: string) => string | null;
  bindings: GatewayBindings;
  ledger: OperationLedger;
  activity?: (sessionId: string, type: Activity) => void;
  beginUpdateWork?: () => () => void;
};
export type McpGateway = {
  handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void>;
  dispatch(call: DispatchCall): Promise<DispatchResult>;
  close(): Promise<void>;
};
type GatewaySession = {
  token: string;
  binding: ResolvedBinding;
  server: Server;
  transport: StreamableHTTPServerTransport;
  active: number;
  retired: boolean;
};
type NodeBindings = { incoming: IncomingMessage; outgoing: ServerResponse };
// What the LLM learns from a send tool: nothing was sent yet, and no result follows.
export const AWAITING_USER_CONFIRMATION = {
  status: 'awaiting_user_confirmation',
  message: '利用者が Noscratch アプリで「送信」を押すまで送られません。同じ内容を再送しないでください。',
} as const;
const SendText = z.looseObject({ text: z.string().min(1).max(sendLimit('slack')), attachments: z.array(z.string().min(1).max(4096)).max(10).optional() });
const toolFailure = (code: string) => ({ isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, code }) }] });
// The LLM learns why a file it named cannot be attached, so it can tell the user.
const attachmentFailure = (code: string, file: string) => ({
  isError: true,
  content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, code, path: file, message: '添付できるのは返信フォルダ内の隠しでないファイル（10個・合計25MBまで）だけです。' }) }],
});
export async function createMcpGateway({ supervisor, bindings, ledger, pending, attachments, replyFolder = () => null, activity = () => {}, beginUpdateWork = () => () => {} }: McpGatewayOptions): Promise<McpGateway> {
  const dispatcher = createProviderDispatcher({ supervisor, ledger });
  const sessions = new Map<string, GatewaySession>();
  let closed = false,
    observedClient: ToolClient | undefined;
  const notify = () => {
    if (closed) return;
    for (const { server } of sessions.values()) void server.sendToolListChanged().catch(() => {});
  };
  const observe = async () => {
    if (closed) return;
    try {
      const { client, generation } = await supervisor.connect();
      if (closed || supervisor.status().generation !== generation || supervisor.status().state !== 'ready') return;
      if (client !== observedClient) {
        observedClient = client;
        client.setNotificationHandler?.(ToolListChangedNotificationSchema, notify);
      }
    } catch {}
  };
  const unsubscribe = supervisor.subscribeStatus(() => {
    notify();
    void observe();
  });
  await observe();
  const revoke = bindings.subscribeRevocation(token => {
    for (const [id, session] of sessions)
      if (session.token === token) {
        // Revoke new access immediately, but closing the SDK server also aborts
        // active request signals. An accepted provider mutation must reach its
        // own result/unknown-outcome settlement before we retire its transport.
        session.retired = true;
        if (!session.active) {
          sessions.delete(id);
          void session.server.close().catch(() => {});
        }
      }
  });
  const reject = (res: ServerResponse, status: number) => {
    res.writeHead(status, { 'Cache-Control': 'no-store' });
    res.end();
  };
  async function handleSdk(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (closed) return reject(res, 503);
      const token = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '')?.[1];
      const binding = token ? bindings.resolve(token) : null;
      if (!token || !binding) return reject(res, 401);
      // Local process endpoint: browser origins cannot exercise reply credentials.
      if (
        !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '') ||
        req.url !== '/mcp' ||
        req.headers.origin ||
        !/^127\.0\.0\.1:\d+$/.test(req.headers.host || '')
      )
        return reject(res, 403);
      const id = req.headers['mcp-session-id'];
      let session = typeof id === 'string' && id ? sessions.get(id) : undefined;
      if (id && (!session || session.token !== token)) return reject(res, 403);
      if (!session) {
        if (req.method !== 'POST') return reject(res, 400);
        if (sessions.size >= 64) return reject(res, 503);
        const server = new Server(
          { name: 'noscratch', version: '2' },
          { capabilities: { tools: { listChanged: true } } },
        );
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: randomUUID,
          onsessioninitialized: sessionId => {
            sessions.set(sessionId, created);
          },
        });
        const created: GatewaySession = { token, binding, server, transport, active: 0, retired: false };
        session = created;
        server.setRequestHandler(ListToolsRequestSchema, async () => {
          if (!bindings.resolve(token)) throw Error('Session revoked');
          try {
            return { tools: (await dispatcher.catalog(binding)).map(tool => ToolSchema.parse(tool)) };
          } catch {
            return { tools: [] };
          }
        });
        server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
          if (!bindings.resolve(token)) throw Error('Session revoked');
          const release = beginUpdateWork();
          created.active++;
          try {
            activity(binding.sessionId, 'tool-start');
            const { operationId, ...args } = request.params.arguments || {};
            const kind = dispatcher.classify(binding, request.params.name);
            // Only the LLM's own tools: file sends are reached only through the Mac app's 送信.
            if (!kind) return toolFailure('CAPABILITY_UNAVAILABLE');
            if (pending && kind === 'mutation') {
              const parsed = SendText.safeParse(args);
              if (!parsed.success) return toolFailure('CAPABILITY_UNAVAILABLE');
              const text = Object.fromEntries(Object.entries(args).filter(([key]) => key !== 'attachments'));
              const files: PendingAttachment[] = [];
              const named = [...new Set(parsed.data.attachments ?? [])];
              if (named.length) {
                if (!attachments || !attachmentsSupported(binding.target.provider)) return toolFailure('ATTACHMENT_UNSUPPORTED');
                for (const file of named) {
                  try { files.push(await attachments.inspect(file, 'llm', replyFolder(binding.sessionId))); }
                  catch (error) { return attachmentFailure(`ATTACHMENT_${error instanceof Error ? error.message : 'NOT_FOUND'}`, file); }
                }
                const over = attachments.checkLimits(files);
                if (over) return attachmentFailure(`ATTACHMENT_${over}`, '');
              }
              const send = pending.offer({ binding, operationId, toolName: request.params.name, arguments: text }, binding.target.provider, files);
              if (!send) return toolFailure('ALREADY_SENDING');
              return { isError: false, content: [{ type: 'text' as const, text: JSON.stringify(AWAITING_USER_CONFIRMATION) }] };
            }
            const result = await dispatcher.dispatch(
              { binding, operationId, toolName: request.params.name, arguments: args },
              {
                signal: extra.signal,
                onprogress: progress => {
                  const progressToken = request.params._meta?.progressToken;
                  if (progressToken !== undefined)
                    void extra
                      .sendNotification({ method: 'notifications/progress', params: { ...progress, progressToken } })
                      .catch(() => {});
                },
              },
            );
            if (!result.ok) return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
            const value = 'value' in result ? result.value : undefined;
            return { ...(typeof value === 'object' && value !== null ? value : {}), isError: false };
          } finally {
            try { activity(binding.sessionId, 'tool-end'); }
            finally {
              release();
              created.active--;
              if (created.retired && !created.active) {
                if (transport.sessionId) sessions.delete(transport.sessionId);
                void server.close().catch(() => {});
              }
            }
          }
        });
        transport.onclose = () => {
          if (transport.sessionId) sessions.delete(transport.sessionId);
        };
        await server.connect(transport);
      }
      await session.transport.handleRequest(req, res);
      if (!session.transport.sessionId) await session.server.close();
    } catch {
      if (!res.headersSent) reject(res, 400);
      else res.end();
    }
  }
  const app = createMcpHttpApp(handleSdk);
  return {
    dispatch: call => dispatcher.dispatch(call),
    async handleHttp(req, res) {
      try {
        const response = await app.fetch(
          new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers: requestHeaders(req) }),
          { incoming: req, outgoing: res },
        );
        if (!res.headersSent) {
          res.writeHead(response.status);
          res.end();
        }
      } catch {
        if (!res.headersSent) reject(res, 400);
        else res.end();
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      unsubscribe();
      revoke();
      bindings.close();
      await Promise.all([...sessions.values()].map(s => s.server.close()));
      sessions.clear();
    },
  };
}

// The adapter documents HTTP/auth only. The SDK owns JSON-RPC parsing, sessions,
// notification/cancellation semantics and streaming the original Node response.
// Mirrors undici's String() coercion of repeated Node header values.
function requestHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers))
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(',') : value);
  return headers;
}
export function createMcpHttpApp(handleSdk: (req: IncomingMessage, res: ServerResponse) => Promise<void>): Hono<{ Bindings: NodeBindings }> {
  const app = new Hono<{ Bindings: NodeBindings }>();
  for (const method of ['GET', 'POST', 'DELETE'] as const)
    app.on(
      method,
      '/mcp',
      describeRoute({
        operationId: `replyMcp${method}`,
        description: 'Session-bound MCP Streamable HTTP, validated and served by the MCP SDK.',
        security: [{ replyBearer: [] }],
        parameters: [
          {
            name: 'Authorization',
            in: 'header',
            required: true,
            schema: { type: 'string', pattern: '^Bearer [a-f0-9]{64}$' },
          },
          { name: 'Mcp-Session-Id', in: 'header', required: method !== 'POST', schema: { type: 'string' } },
        ],
        ...(method === 'POST'
          ? {
              requestBody: {
                required: true,
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      additionalProperties: true,
                      description: 'MCP JSON-RPC message; SDK validates the protocol envelope.',
                    },
                  },
                },
              },
            }
          : {}),
        responses: {
          200: {
            description: 'MCP response or SSE stream',
            content: {
              'application/json': { schema: { type: 'object', additionalProperties: true } },
              'text/event-stream': { schema: { type: 'string' } },
            },
          },
          202: { description: 'Accepted notification' },
          400: { description: 'Invalid MCP request' },
          401: { description: 'Missing or revoked credential' },
          403: { description: 'Foreign session, host or origin' },
          503: { description: 'Gateway unavailable' },
        },
      }),
      async c => {
        await handleSdk(c.env.incoming, c.env.outgoing);
        return c.body(null, 204);
      },
    );
  return app;
}
export const mcpDocumentation = {
  components: {
    securitySchemes: {
      replyBearer: {
        type: 'http' as const,
        scheme: 'bearer',
        description: 'Per-reply credential, invalidated on session removal or runtime restart.',
      },
    },
  },
};
