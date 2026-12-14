// Node-side provider transport contracts shared by the supervisor, dispatcher,
// bound provider and MCP gateway. The SDK Client satisfies ToolClient.
import { z } from "zod";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { RequestOptions } from "@modelcontextprotocol/sdk/shared/protocol.js";
export const ToolResult = z.looseObject({
  isError: z.boolean().optional(),
  content: z.array(z.looseObject({ type: z.string(), text: z.string().optional() })).optional(),
});
export type ToolResult = z.infer<typeof ToolResult>;
export const ToolList = z.looseObject({ tools: z.array(z.looseObject({ name: z.string() })) });
export type ToolList = z.infer<typeof ToolList>;
export type ToolCall = { name: string; arguments: Record<string, unknown> };
export type ToolCallOptions = RequestOptions;
export type ToolClient = {
  callTool(params: ToolCall, resultSchema?: undefined, options?: ToolCallOptions): Promise<ToolResult>;
  listTools(): Promise<ToolList>;
  close?(): Promise<void>;
  setNotificationHandler?: Client["setNotificationHandler"];
};
export type ProviderStatus = { state: string; generation: string | null; extensionConnected?: boolean };
export type ConnectionRegistration = { connectionId: string; generation: string; wsUrl: string };
export type ProviderSupervisor = {
  start(): Promise<object | void>;
  stop(): Promise<void>;
  connect?(): Promise<{ generation: string; client: ToolClient }>;
  status(): ProviderStatus;
  subscribeStatus(listener: (status: ProviderStatus) => void): () => void;
  registerConnection?(input: { connectionId: string; secret: string }): Promise<ConnectionRegistration>;
};
export type ConnectableSupervisor = ProviderSupervisor & Required<Pick<ProviderSupervisor, "connect">>;
export function connectable(supervisor: ProviderSupervisor | null | undefined): supervisor is ConnectableSupervisor {
  return typeof supervisor?.connect === "function";
}
export const firstText = (result: ToolResult): string | undefined =>
  result.content?.find((value) => value.type === "text")?.text;
