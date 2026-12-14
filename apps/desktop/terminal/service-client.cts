import { ensureService, statusService, stopService, type EnsureOptions } from '@slack-terminal/runtime/service-owner';
import { offlineMode } from '@slack-terminal/runtime/observability';
import { managementCredential } from '@slack-terminal/runtime/settings';
import { connectBridge } from '@slack-terminal/runtime/bridge-client';
import { Command, Response, ServerEvent } from '@slack-terminal/runtime/contracts';
import type { z } from 'zod';

type Connection = Awaited<ReturnType<typeof connectBridge>>;
export type ServiceIdentity = Connection['identity'];
export type ServiceEvent = z.infer<typeof ServerEvent>;
export type ServiceResponse = z.infer<typeof Response>;
export type ServiceState =
  | { state: 'disconnected' | 'connecting' | 'update-pending' | 'stopped' | 'upgrade-required' | 'auth-failed' }
  | { state: 'ready'; identity: ServiceIdentity };
export type ErrorReporter = (error: unknown, context: { surface: 'native'; operation: string }) => void;
export interface ServiceClientOptions {
  profile: string;
  ensureService?: typeof ensureService;
  stopService?: typeof stopService;
  reconnectMs?: number;
  reportError?: ErrorReporter;
  /** Offline mode (`pnpm dev`): attach to the loop's own service only, never start one. */
  offline?: boolean;
}
// A service the app starts runs under launchd without the loop's offline environment, so in
// offline mode the app never starts one: only `pnpm dev` does.
export async function attachOnlyService({ profile }: EnsureOptions = {}): ReturnType<typeof ensureService> {
  const running = await statusService(profile === undefined ? {} : { profile });
  if (running) return running;
  throw Object.assign(Error('開発モードではアプリからサーバーを起動しません。pnpm dev を起動し直してください。'), { code: 'SERVICE_UNAVAILABLE' });
}
export interface ServiceClient {
  initialize(options?: { explicitStart?: boolean }): Promise<ServiceIdentity>;
  request(raw: unknown): Promise<ServiceResponse | { ok: false; code: string; message: string }>;
  subscribe(listener: (event: ServiceEvent) => void): () => boolean;
  onState(listener: (state: ServiceState) => void): () => boolean;
  disconnect(): void;
  stop(): Promise<void>;
}
function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
}
export function createServiceClient({
  profile,
  ensureService: ensure = ensureService,
  stopService: stop = stopService,
  reconnectMs = 1000,
  reportError = () => {},
  offline = offlineMode(),
}: ServiceClientOptions): ServiceClient {
  if (offline) ensure = attachOnlyService;
  const listeners = new Set<(event: ServiceEvent) => void>(),
    states = new Set<(state: ServiceState) => void>();
  let connection: Connection | null | undefined,
    connecting: Promise<ServiceIdentity> | null | undefined,
    timer: NodeJS.Timeout | null | undefined,
    generation = 0,
    active = false;
  let state: ServiceState = { state: 'disconnected' };
  const publish = (value: ServiceState): void => {
    state = value;
    for (const listener of states) listener(value);
  };
  const retry = (): void => {
    if (!active || timer) return;
    timer = setTimeout(() => {
      timer = null;
      void initialize().catch(() => {});
    }, reconnectMs);
    timer.unref?.();
  };
  async function initialize({ explicitStart = false }: { explicitStart?: boolean } = {}): Promise<ServiceIdentity> {
    active = true;
    if (connection) return connection.identity;
    if (connecting) return connecting;
    const current = generation;
    publish({ state: 'connecting' });
    connecting = (async () => {
      const descriptor = await ensure({ profile, explicitStart });
      if (
        descriptor.protocolVersion !== 2 ||
        descriptor.minProtocolVersion !== 2 ||
        descriptor.maxProtocolVersion !== 2
      )
        throw Object.assign(Error('共有ランタイムの更新が必要です。CLIでバージョンを確認してください。'), {
          code: 'UPGRADE_REQUIRED',
        });
      if (current !== generation) throw Error('Client disconnected');
      const next = await connectBridge(
        descriptor,
        { managementToken: managementCredential({ profile }) },
        {
          onEvent: event => {
            if (current === generation) {
              const parsed = ServerEvent.parse(event);
              for (const listener of listeners) listener(parsed);
            }
          },
          onClose: () => {
            if (current !== generation) return;
            connection = null;
            publish({ state: 'disconnected' });
            retry();
          },
        },
      );
      if (current !== generation) {
        next.close();
        throw Error('Client disconnected');
      }
      connection = next;
      publish({ state: 'ready', identity: next.identity });
      return next.identity;
    })()
      .catch((error: unknown) => {
        if (current === generation) {
          reportError(error,{surface:'native',operation:'connect'});
          const code = errorCode(error);
          publish({
            state:
              code === 'UPDATE_PENDING'
                ? 'update-pending'
                : code === 'STOPPED'
                ? 'stopped'
                : code === 'UPGRADE_REQUIRED'
                  ? 'upgrade-required'
                  : code === 'AUTH_FAILED'
                    ? 'auth-failed'
                    : 'disconnected',
          });
          if (code !== 'STOPPED' && code !== 'UPGRADE_REQUIRED' && code !== 'AUTH_FAILED') retry();
        }
        throw error;
      })
      .finally(() => {
        if (current === generation) connecting = null;
      });
    return connecting;
  }
  function disconnect(): void {
    active = false;
    generation++;
    clearTimeout(timer ?? undefined);
    timer = null;
    connecting = null;
    const previous = connection;
    connection = null;
    previous?.close();
    publish({ state: 'disconnected' });
  }
  return {
    initialize,
    async request(raw) {
      const command = Command.parse(raw);
      if (!connection && active) {
        try { await initialize(); } catch { /* state subscription owns recovery */ }
      }
      if (!connection) return {ok:false,code:'CONNECTION_PENDING',message:'Noscratchに再接続しています。接続が戻ってから操作してください。'};
      if (command.appId !== connection.identity.appId)
        return {
          ok: false,
          code: 'STALE_APP',
          message: 'サーバーが再起動しました。セッション一覧を更新してください。',
        };
      try { return Response.parse(await connection.request(command)); }
      catch(error) {
        reportError(error,{surface:'native',operation:command.op});
        // A request may have reached the server. Never replay a mutation.
        return {ok:false,code:'CONNECTION_LOST',message:'Noscratchとの接続が切れました。操作結果を確認してから再度操作してください。'};
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onState(listener) {
      states.add(listener);
      listener(state);
      return () => states.delete(listener);
    },
    disconnect,
    async stop() {
      disconnect();
      await stop({ profile });
    },
  };
}
