import * as path from 'node:path';
import { randomUUID, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { readPrivate, atomicWrite, failure } from './descriptor.cjs';
import { createBoundProvider } from './bound-provider.cjs';
import {readInstalledVersions} from './installed-versions.cjs';
import {equalTarget} from './reply-bindings.cjs';
import { ReplyContext } from './reply-contracts.cjs';
import { connectable, type ProviderSupervisor } from './provider-client.cjs';
import type { BoundTarget, Session } from './types.cjs';
const id = z.string().uuid(),
  secret = z.string().regex(/^[a-f0-9]{64}$/);
const Identity = z.strictObject({ connectionId: id, secret });
const Record = z.strictObject({ connectionId: id, secret, principal: id });
const Records = z.array(Record).max(64);
type ConnectionRecord = z.infer<typeof Record>;
export type ExtensionAuth = { id: string; token: string; connectionId: string; background: true };
export type ExtensionManager = {
  replySessionFor(input: { sessionId: string; generation: string; principal: string; connectionId: string; tabId: number }): { session: Session; target: BoundTarget } | null;
  rebindReplyTab(input: { sessionId: string; generation: string; principal: string; connectionId: string; fromTabId: number; toTabId: number }): Session | null;
};
export type ExtensionBridgeOptions = {
  profile: string;
  getProviders: () => ProviderSupervisor | null | undefined;
  getDescriptor: () => { instanceId: string; endpoint: string; publicKey: string } | undefined;
  issueDevice: (principal: string) => { token: string };
  captures: { capture(input: { principal: string; connectionId: string; tabId: number; context: unknown }): Promise<{ captureId: string; expiresAt: number }> };
  getManager: () => ExtensionManager;
};
// Device auth objects are relayed from the terminal server; only these fields are read.
export type DeviceAuth = { id: string; connectionId?: string; background?: boolean } | null | undefined;
const equal = (a: unknown, b: unknown): boolean =>
  typeof a === 'string' &&
  typeof b === 'string' &&
  a.length === b.length &&
  timingSafeEqual(Buffer.from(a), Buffer.from(b));
export type ExtensionBridge = ReturnType<typeof createExtensionBridge>;
export function createExtensionBridge({ profile, getProviders, getDescriptor, issueDevice, captures, getManager }: ExtensionBridgeOptions) {
  const runtimeVersion=readInstalledVersions(profile).runtimeVersion;
  const file = path.join(profile, 'browser-connections.json');
  const raw = readPrivate(file);
  const records: ConnectionRecord[] = raw === null ? [] : Records.parse(JSON.parse(raw));
  const find = (identity: unknown) => {
    const parsed = Identity.parse(identity);
    const record = records.find(r => r.connectionId === parsed.connectionId && equal(r.secret, parsed.secret));
    if (!record) throw failure('TARGET_MISMATCH', 'Unknown browser identity');
    return record;
  };
  const provider = () => {
    const supervisor = getProviders();
    if (!connectable(supervisor)) throw failure('NOT_READY', 'Browser provider is not installed');
    return createBoundProvider({ supervisor });
  };
  return {
    authenticate(connectionId: string | undefined, token: string): ExtensionAuth | null {
      const r = records.find(r => r.connectionId === connectionId && equal(r.secret, token));
      return r ? { id: r.principal, token: r.secret, connectionId: r.connectionId, background: true } : null;
    },
    async bootstrap(identity: unknown) {
      let record: ConnectionRecord;
      if (identity) record = find(identity);
      else {
        if (records.length >= 64) throw failure('CAPTURE_UNAVAILABLE', 'Browser profile limit reached');
        record = { connectionId: randomUUID(), secret: randomBytes(32).toString('hex'), principal: randomUUID() };
      }
      const providers = getProviders();
      if (!providers?.registerConnection) throw failure('NOT_READY', 'Browser provider is not installed');
      const registration = await providers.registerConnection({
        connectionId: record.connectionId,
        secret: record.secret,
      });
      const descriptor = getDescriptor();
      // Bootstrap is only served after start() published the descriptor.
      if (!descriptor) throw Error('Runtime descriptor unavailable');
      const device = issueDevice(record.principal);
      if (!identity) {
        atomicWrite(file, [...records, record]);
        records.push(record);
      }
      return {
        ...(runtimeVersion?{runtimeVersion}:{}),
        ...((({appVersion})=>appVersion?{appVersion}:{})(readInstalledVersions(profile))),
        protocolVersion: 2,
        minProtocolVersion: 2,
        maxProtocolVersion: 2,
        instanceId: descriptor.instanceId,
        endpoint: descriptor.endpoint,
        publicKey: descriptor.publicKey,
        deviceToken: device.token,
        connectionId: record.connectionId,
        secret: record.secret,
        generation: registration.generation,
        wsUrl: registration.wsUrl,
      };
    },
    async readThread({ identity, tabId, target }: { identity?: unknown; tabId?: unknown; target?: unknown }) {
      const record = find(identity);
      const selected = z
        .strictObject({
          workspaceId: z.string().min(1),
          channelId: z.string().min(1),
          threadTs: z.string().min(1),
          messageTs: z.string().min(1),
        })
        .parse(target);
      const bound = provider();
      const { target: resolved } = await bound.probe({
        provider: 'slack',
        connectionId: record.connectionId,
        tabId: probeTab(tabId),
        conversationId: selected.channelId,
        threadId: selected.threadTs,
        messageId: selected.messageTs,
      });
      if (resolved.workspaceId !== selected.workspaceId) throw failure('TARGET_MISMATCH', 'Workspace changed');
      return { context: await bound.readThread({ target: resolved, tabId: probeTab(tabId) }) };
    },

    async resume(auth: DeviceAuth, command: unknown) {
      if (!auth?.background) throw failure('TARGET_MISMATCH', 'Only trusted background may resume');
      const c = z.strictObject({op:z.literal('reply-resume'),instanceId:z.string().min(1),tabId:z.number().int().positive(),sessionId:z.string().min(1).max(128),generation:z.string().min(1).max(128)}).parse(command);
      const manager = getManager();
      const connectionId = auth.connectionId ?? '';
      const lookup = () => manager.replySessionFor({...c,principal:auth.id,connectionId});
      const existing = lookup();
      if (!existing) return null;
      const {target} = existing;
      const {target:current} = await provider().probe({provider:target.provider,connectionId,tabId:c.tabId,conversationId:target.conversationId,threadId:target.threadId,messageId:target.messageId});
      if (!equalTarget(target,current)) throw failure('TARGET_MISMATCH','返信先のアカウントまたはメッセージが変更されました。');
      return lookup()?.session || null;
    },
    // A reopened tab may take over a reply only when it shows the same account, conversation and message.
    async rebind(auth: DeviceAuth, command: unknown) {
      if (!auth?.background) throw failure('TARGET_MISMATCH', 'Only trusted background may rebind');
      const tab = z.number().int().positive();
      const c = z.strictObject({op:z.literal('reply-rebind'),instanceId:z.string().min(1),sessionId:z.string().min(1).max(128),generation:z.string().min(1).max(128),fromTabId:tab,toTabId:tab}).parse(command);
      const manager = getManager();
      const connectionId = auth.connectionId ?? '';
      const existing = manager.replySessionFor({sessionId:c.sessionId,generation:c.generation,principal:auth.id,connectionId,tabId:c.fromTabId});
      if (!existing) return null;
      const {target} = existing;
      const {target:current} = await provider().probe({provider:target.provider,connectionId,tabId:c.toTabId,conversationId:target.conversationId,threadId:target.threadId,messageId:target.messageId});
      if (!equalTarget(target,current)) throw failure('TARGET_MISMATCH','開き直したタブの会話が、返信を始めた会話と一致しません。');
      return manager.rebindReplyTab({sessionId:c.sessionId,generation:c.generation,principal:auth.id,connectionId,fromTabId:c.fromTabId,toTabId:c.toTabId});
    },
    async capture(auth: DeviceAuth, command: unknown) {
      if (!auth?.background) throw failure('TARGET_MISMATCH', 'Only trusted background may capture');
      const parsed = z
        .strictObject({
          op: z.literal('reply-capture'),
          instanceId: z.string(),
          tabId: z.number().int().positive(),
          context: ReplyContext,
        })
        .parse(command);
      return captures.capture({
        principal: auth.id,
        connectionId: auth.connectionId ?? '',
        tabId: parsed.tabId,
        context: parsed.context,
      });
    },
  };
}
// The bound provider validates the tab route; non-numbers fail there as before.
const probeTab = (tabId: unknown): number => (typeof tabId === 'number' ? tabId : Number.NaN);
