// Run by the installed release's bundled Node: starts the packaged service with a
// fake Codex adapter and reports which executable path a reply session received.
// argv: <profile> <release>
import path from 'node:path';
import { createRequire } from 'node:module';
import { get } from '../helpers.mts';
type Target = { provider: string; connectionId: string; workspaceId: string; accountId: string; conversationId: string; threadId: string; messageId: string };
type FixtureService = {
  descriptor: { instanceId: string };
  runtime: {
    replyBindings: { registerCapture(input: { target: Target; tabId: number; principal: string; expiresAt: number }): unknown };
    manager: {
      createReplySession(client: string, command: Record<string, string>, capture: { target: Target; credentialRef: string }, principal: string): Promise<unknown>;
    };
  };
  stop(): Promise<void>;
};
// Only members are claimed; registerCapture and createReplySession results are checked where used.
type ServerModule = { serve(options: { profile: string; staticRoot: string; defaultCwd: string }): Promise<unknown> };
const isFunction = (value: unknown): boolean => typeof value === 'function';
const isServerModule = (value: unknown): value is ServerModule => isFunction(get(value, 'serve'));
const isService = (value: unknown): value is FixtureService =>
  typeof get(value, 'descriptor', 'instanceId') === 'string' &&
  isFunction(get(value, 'runtime', 'replyBindings', 'registerCapture')) &&
  isFunction(get(value, 'runtime', 'manager', 'createReplySession')) &&
  isFunction(get(value, 'stop'));
const [profile, release] = process.argv.slice(2);
if (profile === undefined || release === undefined) throw Error('profile and release arguments required');
const req = createRequire(path.join(release, 'package.json'));
let observed: unknown;
Reflect.set(req.cache, req.resolve('@slack-terminal/runtime/codex-process'), {
  exports: {
    spawnCodexProcess: (_prompt: string, options: { codexPath?: string }) => {
      observed = options.codexPath;
      let exit: ((event: { exitCode: number }) => void) | undefined;
      return { write() {}, resize() {}, onData() {}, onExit(fn: (event: { exitCode: number }) => void) { exit = fn; }, kill() { exit?.({ exitCode: 0 }); } };
    },
  },
});
(async () => {
  const server: unknown = req('./cli/src/main.cjs');
  if (!isServerModule(server)) throw Error('Unsupported packaged server');
  const service = await server.serve({ profile, staticRoot: path.join(release, 'cli/static'), defaultCwd: profile });
  if (!isService(service)) throw Error('Unsupported packaged service');
  try {
    const target = { provider: 'slack', connectionId: 'fixture-connection', workspaceId: 'T0EXAMPLE1', accountId: 'U123', conversationId: 'C123', threadId: '1.0', messageId: '1.0' };
    const credentialRef = service.runtime.replyBindings.registerCapture({ target, tabId: 7, principal: 'user', expiresAt: Date.now() + 60000 });
    if (typeof credentialRef !== 'string') throw Error('registerCapture returned no credential reference');
    const result = await service.runtime.manager.createReplySession('client', { op: 'create', appId: service.descriptor.instanceId, requestId: 'codex-path', cwd: profile, title: 'reply', codexPrompt: 'draft' }, { target, credentialRef }, 'user');
    const ok = get(result, 'ok');
    if (typeof ok !== 'boolean') throw Error('Unexpected reply session result');
    if (!ok) throw Error(JSON.stringify(result));
    console.log(JSON.stringify({ codexPath: observed }));
  } finally {
    await service.stop();
  }
})().catch(e => {
  console.error(e);
  process.exitCode = 1;
});
