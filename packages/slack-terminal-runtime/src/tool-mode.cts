// How the reply and knowledge LLMs reach Noscratch. 'mcp' (the default): through the service's own
// loopback MCP server. 'files' (development mode started with `-- --no-mcp`, for a company account
// where Claude Code's hooks and MCP are not allowed): no MCP server at all; the LLM writes its text
// to its own outbox folder (outbox.cts) and the service puts it in the same confirmation panels.
export type ToolMode = 'mcp' | 'files';
export function toolModeFromEnv(env: Readonly<Record<string, string | undefined>>): ToolMode {
  return env.NOSCRATCH_NO_MCP === '1' ? 'files' : 'mcp';
}
