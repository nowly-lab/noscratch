import { execFile, execFileSync, spawn } from 'node:child_process';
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
type Inspect<R> = (args: string[]) => R;
const parseServers = (raw: string): unknown[] => {
  const parsed = JsonArray.safeParse(JSON.parse(raw));
  if (!parsed.success) throw fail();
  return parsed.data;
};
const checkCredential = (mcp: Partial<McpCredential> | undefined): { endpoint: string; token: string } => {
  const endpoint = mcp?.endpoint, token = mcp?.token;
  if (typeof endpoint !== 'string' || typeof token !== 'string') throw fail();
  if (!/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(endpoint) || !/^[a-f0-9]{64}$/.test(token)) throw fail();
  return { endpoint, token };
};
// Noscratch uses no hooks, and Codex turns them on by default: every reply turns them off.
const HOOKS_OFF = ['-c', 'features.hooks=false'];
// No-MCP mode (tool-mode.cts) also turns off apps and plugins, which bring MCP tools of their own.
const NO_MCP_FEATURES = [...HOOKS_OFF, '-c', 'features.apps=false', '-c', 'features.plugins=false'];
// Every inherited MCP server is disabled.
const disablingArgs = (inherited: unknown[]): string[] =>
  inherited.flatMap(server => {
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
// Only the reply's own server stays.
const isolatingArgs = (inherited: unknown[], endpoint: string): string[] => [
  ...disablingArgs(inherited),
  '-c', `mcp_servers.noscratch={url=${JSON.stringify(endpoint)},bearer_token_env_var="${TOKEN_ENV}",enabled=true}`,
  ...HOOKS_OFF,
];
const noMcpArgs = (inherited: unknown[]): string[] => [...disablingArgs(inherited), ...NO_MCP_FEATURES];
const checkNone = (effective: unknown[]): void => {
  if (effective.some(server => prop(server, 'enabled'))) throw fail();
};
const withoutToken = <E extends Record<string, string | undefined>>(env: E): E => {
  const copy = { ...env };
  delete copy[TOKEN_ENV];
  return copy;
};
const checkEffective = (effective: unknown[], endpoint: string): void => {
  const enabled = effective.filter(server => prop(server, 'enabled'));
  const only = enabled[0], transport = prop(only, 'transport');
  if (
    enabled.length !== 1 ||
    prop(only, 'name') !== 'noscratch' ||
    prop(transport, 'type') !== 'streamable_http' ||
    prop(transport, 'url') !== endpoint ||
    prop(transport, 'bearer_token_env_var') !== TOKEN_ENV
  )
    throw fail();
};
const listArgs = (args: string[]) => [...args, 'mcp', 'list', '--json'];
// Codex refuses a -c key it does not know. A Codex that predates one of our features.X=false keys
// cannot have that feature on, so the key is left out and the check runs again. Any other refusal fails.
const unknownFeature = (error: unknown, args: string[]): string[] | null => {
  const stderr = prop(error, 'stderr');
  const text = typeof stderr === 'string' ? stderr : Buffer.isBuffer(stderr) ? stderr.toString() : '';
  const key = /unknown configuration field `(features\.[a-z_]+)`/.exec(text)?.[1];
  const at = key ? args.indexOf(`${key}=false`) : -1;
  return at > 0 && args[at - 1] === '-c' ? [...args.slice(0, at - 1), ...args.slice(at + 1)] : null;
};
const settle = (args: string[], inspect: Inspect<unknown[]>): { args: string[]; effective: unknown[] } => {
  for (;;) {
    try { return { args, effective: inspect(args) }; }
    catch (error) { const fewer = unknownFeature(error, args); if (!fewer) throw error; args = fewer; }
  }
};
const settleAsync = async (args: string[], inspect: Inspect<Promise<unknown[]>>): Promise<{ args: string[]; effective: unknown[] }> => {
  for (;;) {
    try { return { args, effective: await inspect(args) }; }
    catch (error) { const fewer = unknownFeature(error, args); if (!fewer) throw error; args = fewer; }
  }
};
export function createCodexMcpConfig<E extends Record<string, string | undefined>>({ executable = 'codex', cwd, env, mcp }: CodexMcpOptions<E>): CodexMcpConfig<E> {
  try {
    const { endpoint, token } = checkCredential(mcp);
    const inspect: Inspect<unknown[]> = args => parseServers(execFileSync(executable, listArgs(args), { cwd, env, timeout: 5000, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).toString());
    const { args, effective } = settle(isolatingArgs(inspect([]), endpoint), inspect);
    checkEffective(effective, endpoint);
    return { args, env: { ...env, [TOKEN_ENV]: token } };
  } catch {
    throw fail();
  }
}
// The same check without blocking the service: replies resumed at startup use it.
export async function createCodexMcpConfigAsync<E extends Record<string, string | undefined>>({ executable = 'codex', cwd, env, mcp }: CodexMcpOptions<E>): Promise<CodexMcpConfig<E>> {
  try {
    const { endpoint, token } = checkCredential(mcp);
    const inspect: Inspect<Promise<unknown[]>> = args => new Promise((resolve, reject) => execFile(executable, listArgs(args), { cwd, env, timeout: 5000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stderr })); else { try { resolve(parseServers(stdout)); } catch (parseError) { reject(parseError); } }
    }));
    const { args, effective } = await settleAsync(isolatingArgs(await inspect([]), endpoint), inspect);
    checkEffective(effective, endpoint);
    return { args, env: { ...env, [TOKEN_ENV]: token } };
  } catch {
    throw fail();
  }
}
export type CodexNoMcpOptions<E extends Record<string, string | undefined>> = { executable?: string; cwd?: string; env: E };
// No-MCP mode: every MCP server off and none added, hooks, apps and plugins off; checked the same way.
export function createCodexNoMcpConfig<E extends Record<string, string | undefined>>({ executable = 'codex', cwd, env }: CodexNoMcpOptions<E>): { args: string[]; env: E } {
  try {
    const clean = withoutToken(env);
    const inspect: Inspect<unknown[]> = args => parseServers(execFileSync(executable, listArgs(args), { cwd, env: clean, timeout: 5000, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).toString());
    const { args, effective } = settle(noMcpArgs(inspect([])), inspect);
    checkNone(effective);
    return { args, env: clean };
  } catch {
    throw fail();
  }
}
export async function createCodexNoMcpConfigAsync<E extends Record<string, string | undefined>>({ executable = 'codex', cwd, env }: CodexNoMcpOptions<E>): Promise<{ args: string[]; env: E }> {
  try {
    const clean = withoutToken(env);
    const inspect: Inspect<Promise<unknown[]>> = args => new Promise((resolve, reject) => execFile(executable, listArgs(args), { cwd, env: clean, timeout: 5000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stderr })); else { try { resolve(parseServers(stdout)); } catch (parseError) { reject(parseError); } }
    }));
    const { args, effective } = await settleAsync(noMcpArgs(await inspect([])), inspect);
    checkNone(effective);
    return { args, env: clean };
  } catch {
    throw fail();
  }
}
// The app server's own resolved config: no MCP server enabled, and hooks, apps and plugins not on.
export function assertCodexNoMcp(config: unknown): void {
  const features = prop(config, 'features');
  if (enabledServers(prop(config, 'mcp_servers')).length !== 0 || ['hooks', 'apps', 'plugins'].some(feature => prop(features, feature) === true)) throw fail();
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
