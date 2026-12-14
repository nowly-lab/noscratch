// Native Messaging has only bootstrap and bound thread reads; no Electron or shell.
import { z } from 'zod';
import type { Readable, Writable } from 'node:stream';
import { ensureService, defaultProfile, type EnsureOptions, type ServiceIdentity } from './service-owner.cjs';
import { managementCredential } from './settings.cjs';
import { failure } from './descriptor.cjs';
import { bridgeRequest, type BridgeCommand, type BridgeDescriptor, type BridgeOptions } from './bridge-client.cjs';
import { isAllowedExtensionOrigin } from './extension-origins.cjs';
import { createObservability, type Observability } from './observability.cjs';
import { errorCode, errorMessage } from './errors.cjs';
const identity = z.strictObject({ connectionId: z.string().uuid(), secret: z.string().regex(/^[a-f0-9]{64}$/) });
const requestSchema = z.discriminatedUnion('type', [
  z.strictObject({type:z.literal('diagnostic'),protocolVersion:z.literal(2),code:z.enum(['RENDERER_ERROR','UNHANDLED_REJECTION','CONNECTION_LOST'])}),
  z.strictObject({ type: z.literal('connect'), protocolVersion: z.number().int().optional(), identity: identity.optional() }),
  z.strictObject({
    type: z.literal('read-thread'),
    protocolVersion: z.literal(2),
    identity,
    tabId: z.number().int().positive(),
    target: z.strictObject({
      workspaceId: z.string(),
      channelId: z.string(),
      threadTs: z.string(),
      messageTs: z.string(),
    }),
  }),
]);
export type NativeRequest = z.infer<typeof requestSchema>;
type NativeCommand = { op: 'extension-bootstrap' | 'extension-read-thread'; [key: string]: unknown };
export type NativeHostOptions = {
  observabilityConfig?: string;
  telemetry?: Observability;
  profile?: string;
  ensureService?: (options: EnsureOptions) => Promise<ServiceIdentity>;
  request?: (descriptor: ServiceIdentity, command: NativeCommand) => Promise<unknown>;
  requestBridge?: (descriptor: BridgeDescriptor, command: BridgeCommand, auth: object, options?: BridgeOptions) => Promise<unknown>;
  credential?: () => string | null;
};
export type NativeHandler = (raw: unknown) => Promise<unknown>;
export function createNativeHost({observabilityConfig,telemetry, profile = defaultProfile(), ensureService: ensure = ensureService, request, requestBridge = bridgeRequest, credential = () => managementCredential({ profile }) }: NativeHostOptions = {}): NativeHandler {
  const call =
    request ||
    ((descriptor: ServiceIdentity, command: NativeCommand) =>
      requestBridge(descriptor, command, { managementToken: credential() }, { timeoutMs: command.op === 'extension-read-thread' ? 75000 : 15000 }));
  return async raw => {
    const parsed = requestSchema.safeParse(raw);
    if (!parsed.success) throw failure('INVALID_REQUEST', 'Invalid native request');
    const r = parsed.data;
    if (r.protocolVersion !== 2) throw failure('UPGRADE_REQUIRED', 'Noscratch extension update required');
    if(r.type==='diagnostic'){
      const reporter=telemetry||createObservability({profile,configFile:observabilityConfig});
      reporter.report({code:r.code},{surface:'extension',operation:'unknown'});await reporter.flush();return {ok:true};
    }
    const descriptor = await ensure({ profile, explicitStart: false });
    if (descriptor.protocolVersion !== 2 || descriptor.minProtocolVersion !== 2 || descriptor.maxProtocolVersion !== 2)
      throw failure('UPGRADE_REQUIRED', 'Noscratch runtime update required');
    return call(
      descriptor,
      r.type === 'connect'
        ? { op: 'extension-bootstrap', identity: r.identity }
        : { op: 'extension-read-thread', identity: r.identity, tabId: r.tabId, target: r.target },
    );
  };
}
export function serve(input: Readable, output: Writable, origin: string | undefined, handle: NativeHandler = createNativeHost()): boolean {
  // Chrome passes the caller origin with a trailing slash; only allowed_origins can launch us.
  if (!origin?.endsWith('/') || !isAllowedExtensionOrigin(origin)) return false;
  let buffer = Buffer.alloc(0),
    handled = false;
  const reply = (value: unknown) => {
    const body = Buffer.from(JSON.stringify(value)),
      header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    output.write(Buffer.concat([header, body]));
  };
  input.on('data', async (chunk: Buffer) => {
    if (handled) return;
    buffer = Buffer.concat([buffer, chunk]);
    if (buffer.length < 4) return;
    const length = buffer.readUInt32LE(0);
    if (length > 8192 || buffer.length > 8196) {
      handled = true;
      reply({ code: 'INVALID_REQUEST', error: 'Invalid request' });
      return;
    }
    if (buffer.length < length + 4) return;
    handled = true;
    try {
      const message: unknown = JSON.parse(buffer.subarray(4).toString('utf8'));
      const request = requestSchema.safeParse(message);
      if (!request.success) throw failure('INVALID_REQUEST', 'Invalid native request');
      reply(await handle(request.data));
    } catch (e) {
      reply({
        code: codeOf(e) || 'CAPTURE_UNAVAILABLE',
        error:
          errorCode(e) === 'STOPPED'
            ? 'ローカルサーバーは停止しています。管理画面またはCLIから開始してください。'
            : errorMessage(e) || 'Local runtime unavailable',
      });
    }
  });
  return true;
}
// Thrown codes are relayed as-is (bridge failures may carry non-string codes).
function codeOf(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
}
if (require.main === module && !serve(process.stdin, process.stdout, process.argv[2])) process.exitCode = 1;
