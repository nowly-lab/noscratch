import { execFileSync, spawn } from 'node:child_process';
import { z } from 'zod';
import type { McpCredential } from './types.cjs';
const fail = () => Object.assign(Error('CODEX_MCP_ISOLATION_UNSUPPORTED'), { code: 'CODEX_MCP_ISOLATION_UNSUPPORTED' });
const TOKEN_ENV = 'NOSCRATCH_MCP_TOKEN';
// Untrusted CLI JSON: read fields structurally and validate each value at use.
const prop = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
const JsonArray = z.array(z.unknown());
const enabledServers = (servers: unknown): [string, unknown][] => {
  const record = z.record(z.string(), z.unknown()).safeParse(servers || {});
  if (!record.success) throw fail();
  return Object.entries(record.data).filter(([, server]) => prop(server, 'enabled') !== false);
};
export type CodexMcpConfig<E extends Record<string, string | undefined>> = { args: string[]; env: E & { [TOKEN_ENV]: string } };
export type CodexMcpOptions<E extends Record<string, string | undefined>> = { executable?: string; cwd?: string; env: E; mcp?: Partial<McpCredential> };
export function createCodexMcpConfig<E extends Record<string, string | undefined>>({ executable = 'codex', cwd, env, mcp }: CodexMcpOptions<E>): CodexMcpConfig<E> {
  try {
    const endpoint = mcp?.endpoint, token = mcp?.token;
    if (typeof endpoint !== 'string' || typeof token !== 'string') throw fail();
    if (!/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(endpoint) || !/^[a-f0-9]{64}$/.test(token)) throw fail();
    const inspect = (args: string[]): unknown[] => {
      const parsed = JsonArray.safeParse(JSON.parse(
        execFileSync(executable, [...args, 'mcp', 'list', '--json'], {
          cwd,
          env,
          timeout: 5000,
          maxBuffer: 1024 * 1024,
          stdio: ['ignore', 'pipe', 'pipe'],
        }).toString(),
      ));
      if (!parsed.success) throw fail();
      return parsed.data;
    };
    const inherited = inspect([]);
    const args = inherited.flatMap(server => {
      const name = prop(server, 'name');
      if (typeof name !== 'string' || !/^[A-Za-z0-9_-]+$/.test(name)) throw fail();
      const transport = prop(prop(server, 'transport'), 'type');
      if (transport !== 'stdio' && transport !== 'streamable_http') throw fail();
      // Plugin-defined servers may not have a base table. Supply a valid inert
      // transport plus enabled=false; no inherited secrets enter argv.
      return [
        '-c',
        `mcp_servers.${name}={${transport === 'stdio' ? 'command="/usr/bin/false"' : 'url="http://127.0.0.1:9/disabled"'},enabled=false}`,
      ];
    });
    args.push(
      '-c',
      `mcp_servers.noscratch={url=${JSON.stringify(endpoint)},bearer_token_env_var="${TOKEN_ENV}",enabled=true}`,
    );
    const effective = inspect(args),
      enabled = effective.filter(server => prop(server, 'enabled'));
    const only = enabled[0], transport = prop(only, 'transport');
    if (
      enabled.length !== 1 ||
      prop(only, 'name') !== 'noscratch' ||
      prop(transport, 'type') !== 'streamable_http' ||
      prop(transport, 'url') !== endpoint ||
      prop(transport, 'bearer_token_env_var') !== TOKEN_ENV
    )
      throw fail();
    return { args, env: { ...env, [TOKEN_ENV]: token } };
  } catch {
    throw fail();
  }
}
export function assertCodexMcpIsolation(config: unknown, endpoint: string | undefined): void {
  const enabled = enabledServers(prop(config, 'mcp_servers'));
  const [name, server] = enabled[0] ?? [];
  if (
    enabled.length !== 1 ||
    name !== 'noscratch' ||
    prop(server, 'url') !== endpoint ||
    prop(server, 'bearer_token_env_var') !== TOKEN_ENV
  )
    throw fail();
}
// Exercise the app-server's own resolver without starting a thread or any MCP
// client. This detects a CLI whose list command accepts overrides but server ignores them.
export async function verifyCodexMcpConfig({ executable = 'codex', cwd, configured }: { executable?: string; cwd?: string; configured: { args: string[]; env: Record<string, string | undefined> } }): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const child = spawn(executable, [...configured.args, 'app-server', '--stdio'], {
      cwd,
      env: configured.env,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let output = '',
      done = false,
      verified = false;
    let force: NodeJS.Timeout | undefined;
    const finish = (success: boolean): void => {
      if (done) return;
      done = true;
      verified = success;
      clearTimeout(timer);
      child.kill('SIGTERM');
      force = setTimeout(() => child.kill('SIGKILL'), 2000);
      force.unref();
    };
    const timer = setTimeout(() => finish(false), 5000);
    child.on('error', () => finish(false));
    child.on('close', () => {
      clearTimeout(timer);
      clearTimeout(force);
      verified ? resolve(true) : reject(fail());
    });
    child.stdout.on('data', (data: Buffer) => {
      output += data;
      if (output.length > 1024 * 1024) return finish(false);
      let index;
      while ((index = output.indexOf('\n')) >= 0) {
        const line = output.slice(0, index);
        output = output.slice(index + 1);
        try {
          const message: unknown = JSON.parse(line);
          if (typeof message !== 'object' || message === null) throw Error('Invalid message');
          const id = prop(message, 'id'), error = prop(message, 'error');
          if (id === 1) {
            if (error) return finish(false);
            child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
            child.stdin.write(
              JSON.stringify({ id: 2, method: 'config/read', params: { includeLayers: false, cwd } }) + '\n',
            );
          }
          if (id === 2) {
            const entries = enabledServers(prop(prop(prop(message, 'result'), 'config'), 'mcp_servers'));
            const [name, server] = entries[0] ?? [];
            finish(
              !error &&
                entries.length === 1 &&
                name === 'noscratch' &&
                prop(server, 'bearer_token_env_var') === TOKEN_ENV &&
                configured.args.some(arg => arg.includes(`url=${JSON.stringify(prop(server, 'url'))}`)),
            );
          }
        } catch {
          finish(false);
        }
      }
    });
    child.stdin.on('error', () => finish(false));
    child.stdin.write(
      JSON.stringify({
        id: 1,
        method: 'initialize',
        params: {
          clientInfo: { name: 'noscratch_doctor', version: '2' },
          capabilities: { experimentalApi: true },
        },
      }) + '\n',
    );
  });
}
