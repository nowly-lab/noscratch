import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { registerHooks } from 'node:module';
import type { Runtime, RuntimeOptions, Pty, ProviderSupervisor } from '../../src/runtime.cjs';
import type { CaptureRequest } from '../../src/replies.cjs';
import type { BoundTarget, PtyExit } from '../../src/types.cjs';

export type FakePty = Pty & {
  writes: string[];
  prompts: string[];
  emit(value: string): void;
  lateExit(): void;
  enqueue(value: string): Promise<void>;
};
export type FixtureCapture = { target: BoundTarget; tabId?: number; credentialRef?: string };
export type MakeRuntimeOptions = {
  profile?: string;
  managedDefault?: boolean;
  headless?: boolean;
  spawnReply?: RuntimeOptions['spawnReply'];
  checkLlm?: RuntimeOptions['checkLlm'];
  now?: () => number;
  providerFactory?: RuntimeOptions['providerFactory'];
  resolveCapture?: ((request: CaptureRequest) => Promise<FixtureCapture>) | null;
  onDiagnostic?: RuntimeOptions['onDiagnostic'];
  management?: RuntimeOptions['management'];
  chooseDirectory?: RuntimeOptions['chooseDirectory'];
  toolMode?: RuntimeOptions['toolMode'];
};

export async function makeRuntime(options: MakeRuntimeOptions = {}) {
  const profile = options.profile || fs.mkdtempSync(path.join(os.tmpdir(), 'slack-runtime-'));
  const defaultCwd = options.managedDefault ? path.join(profile, 'workspaces') : profile;
  fs.mkdirSync(defaultCwd, { recursive: true, mode: 0o700 });
  const children = new Set<FakePty>(), processes: FakePty[] = [], electronImports: string[] = [];
  const spawnPty = (): FakePty => {
    let data: ((value: string) => void) | undefined, exit: ((event: PtyExit) => void) | undefined;
    const child: FakePty = {
      writes: [], prompts: [],
      write(value) { this.writes.push(value); },
      resize() {},
      onData(fn) { data = fn; },
      onExit(fn) { exit = fn; },
      onActivity() { return {dispose(){}}; },
      emit(value) { data?.(value); },
      lateExit() { exit?.({exitCode:0}); },
      async enqueue(value) { this.prompts.push(value); },
      kill() { if (children.delete(child)) exit?.({ exitCode: 0 }); },
    };
    children.add(child); processes.push(child); return child;
  };
  const electronFree = async <T,>(run: () => Promise<T>): Promise<T> => {
    const hooks = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === 'electron') { electronImports.push(specifier); throw Error('Electron unavailable'); }
        return nextResolve(specifier, context);
      },
    });
    try { return await run(); } finally { hooks.deregister(); }
  };
  const fixtureProvider = (): ProviderSupervisor => ({start:async()=>{},stop:async()=>{},connect:async()=>{throw Error('Fixture upstream unavailable');},status:()=>({state:'starting',generation:null}),subscribeStatus:()=>()=>{}});
  const resolveCapture = options.resolveCapture;
  let runtime: Runtime | undefined;
  try {
    runtime = await electronFree(async () => {
      const { createRuntime } = await import('../../src/runtime.cjs');
      return createRuntime({
        profile, staticRoot: profile, defaultCwd, shell: '/bin/zsh',
        spawnPty, spawnReply: options.spawnReply || (() => spawnPty()),
        checkLlm: options.checkLlm,
        now: options.now || (() => 0), providerFactory: options.providerFactory || (resolveCapture?fixtureProvider:undefined),
        resolveCapture: resolveCapture ? (async request=>{
          const capture=await resolveCapture(request);
          if (!runtime) throw Error('Runtime is not ready');
          return {...capture,tabId:capture.tabId || 7,credentialRef:runtime.replyBindings.registerCapture({target:capture.target,tabId:7,principal:request.principal,expiresAt:(options.now?.() || 0)+300000})};
        }) : undefined,
        onDiagnostic: options.onDiagnostic,
        management: options.management,
        ...(options.toolMode ? { toolMode: options.toolMode } : {}),
        chooseDirectory: options.headless ? undefined : options.chooseDirectory || (async () => profile),
        temporaryDirectory: path.join(profile, 'temporary'),
      });
    });
  } catch (error) {
    fs.rmSync(profile, { recursive: true, force: true });
    throw error;
  }
  const created = runtime;
  // Like the service: saved replies resume once the runtime is up.
  const startService = async () => { const descriptor = await created.start(); await created.resumeSaved(); return descriptor; };
  if(resolveCapture)await startService();
  return {
    ...created, profile, defaultCwd, processes, electronImports,
    start: () => electronFree(startService),
    stop: () => electronFree(() => created.stop()),
    liveOwnedChildren: () => children.size,
    command(clientId: string, op: string, data: Record<string, unknown> = {}, principal: string = clientId) {
      return created.manager.request(clientId, { op, appId: created.instanceId, ...data }, principal);
    },
    async cleanup() { await electronFree(() => created.stop()); fs.rmSync(profile, { recursive: true, force: true }); },
  };
}
export type FixtureRuntime = Awaited<ReturnType<typeof makeRuntime>>;
