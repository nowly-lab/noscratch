import type { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js' with { 'resolution-mode': 'import' };
import type { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js' with { 'resolution-mode': 'import' };
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js' with { 'resolution-mode': 'import' };
import type { CallToolRequest, CallToolResult, ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js' with { 'resolution-mode': 'import' };
import type { ConnectableSupervisor, ProviderStatus } from '../src/provider-client.cjs';

export const target = Object.freeze({
  provider: 'slack',
  connectionId: 'profile-A',
  workspaceId: 'T000001',
  accountId: 'U000001',
  conversationId: 'C000001',
  threadId: '1720000000.000001',
  messageId: '1720000001.000001',
});
export const binding = Object.freeze({
  sessionId: 'session-A',
  credentialRef: 'capture-A',
  target,
  tabId: 7,
  principal: 'user-A',
});
export type ToolCallParams = CallToolRequest['params'];
export type ToolCallExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;
export type ToolHandler = (params: ToolCallParams, extra: ToolCallExtra) => CallToolResult | Promise<CallToolResult>;
export type Upstream = {
  calls: ToolCallParams[];
  binding: typeof binding;
  target: typeof target;
  setHandler(fn: ToolHandler | null): void;
  notifyToolsChanged(): Promise<void>;
  setTools(value: string[]): void;
  status(): ProviderStatus & { generation: string };
  subscribeStatus(fn: (status: ProviderStatus) => void): () => boolean;
  connect(): Promise<{ generation: string; client: McpClient }>;
  restart(): Promise<void>;
  disconnect(): Promise<void>;
};
export async function upstream(): Promise<Upstream> {
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { CallToolRequestSchema, ListToolsRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
  let current: { server: McpServer; client: McpClient } | null = null,
    generation = 0,
    handler: ToolHandler | null = null,
    tools = ['slack__read_thread', 'slack__send_message', 'slack__files_ready', 'slack__send_files'];
  const calls: ToolCallParams[] = [];
  const listeners = new Set<(status: ProviderStatus) => void>();
  const h: Upstream = {
    calls,
    binding,
    target,
    setHandler(fn) {
      handler = fn;
    },
    async notifyToolsChanged() {
      if (!current) throw TypeError("Cannot read properties of null (reading 'server')");
      await current.server.sendToolListChanged();
    },
    setTools(value) {
      tools = value;
    },
    status: () => ({ state: current ? 'ready' : 'starting', generation: String(generation) }),
    subscribeStatus(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async connect() {
      if (!current) throw Error('NOT_READY');
      return { generation: String(generation), client: current.client };
    },
    async restart() {
      await h.disconnect();
      generation++;
      const server = new Server(
        { name: 'fake-provider', version: '1' },
        { capabilities: { tools: { listChanged: true } } },
      );
      server.setRequestHandler(ListToolsRequestSchema, () => ({
        tools: tools.map(name => ({ name, inputSchema: { type: 'object' as const } })),
      }));
      server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
        calls.push(req.params);
        if (handler) return handler(req.params, extra);
        const value = req.params.name.endsWith('inspect_context')
          ? (({ connectionId: _connectionId, ...identity }) => identity)(target)
          : { messages: [], generation };
        return { content: [{ type: 'text', text: JSON.stringify(value) }] };
      });
      const client = new Client({ name: 'upstream-test', version: '1' });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await server.connect(a);
      await client.connect(b);
      current = { server, client };
      listeners.forEach(fn => fn(h.status()));
    },
    async disconnect() {
      const old = current;
      current = null;
      listeners.forEach(fn => fn(h.status()));
      await old?.client.close();
      await old?.server.close();
    },
  };
  await h.restart();
  return h;
}
// The supervisor view of the harness; each call forwards to the harness when made,
// so tests that replace a harness method later still reach it.
export const supervised = (up: Upstream): ConnectableSupervisor => ({
  start: async () => {},
  stop: async () => {},
  status: () => up.status(),
  subscribeStatus: fn => up.subscribeStatus(fn),
  connect: () => up.connect(),
});
