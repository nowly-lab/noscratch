import { connectBridge, type BridgeConnection } from './bridge-client.cjs';
import { readDescriptor } from './descriptor.cjs';
import { managementCredential } from './settings.cjs';
// A management connection for local tools other than the Mac app (the Claude Code MCP).
// It never starts the service: when Noscratch is not running it answers NOT_RUNNING.
export type ManagementCommand = { op: string; [key: string]: unknown };
export type ManagementRequester = {
  request(command: ManagementCommand): Promise<unknown>;
  close(): void;
};
export type ManagementRequesterOptions = {
  profile: string;
  connect?: typeof connectBridge;
  descriptor?: typeof readDescriptor;
  credential?: typeof managementCredential;
  // Longer than a provider dispatch (30 s), so a slow send is not reported as failed.
  timeoutMs?: number;
};
type CodedError = Error & { code: string };
export const NOT_RUNNING_MESSAGE = 'Noscratch アプリを起動してください。';
const failure = (code: string, message: string): CodedError => Object.assign(Error(message), { code });
const codeOf = (error: unknown) =>
  typeof error === 'object' && error !== null && typeof Reflect.get(error, 'code') === 'string' ? String(Reflect.get(error, 'code')) : '';
export function createManagementRequester({
  profile,
  connect = connectBridge,
  descriptor = readDescriptor,
  credential = managementCredential,
  timeoutMs = 45000,
}: ManagementRequesterOptions): ManagementRequester {
  let connection: Promise<BridgeConnection> | null = null;
  const open = (): Promise<BridgeConnection> => {
    if (connection) return connection;
    const found = descriptor(profile);
    const token = credential({ profile });
    if (!found || !token) return Promise.reject(failure('NOT_RUNNING', NOT_RUNNING_MESSAGE));
    // readDescriptor accepts only protocol 2, so an older service reads as not running.
    const next = connect(found, { managementToken: token }, { timeoutMs, onClose: () => { if (connection === next) connection = null; } }).catch(
      (error: unknown) => {
        if (connection === next) connection = null;
        const code = codeOf(error);
        throw code === 'AUTH_FAILED' ? error : failure('NOT_RUNNING', NOT_RUNNING_MESSAGE);
      },
    );
    connection = next;
    return next;
  };
  return {
    async request(command) {
      const bridge = await open();
      return bridge.request({ ...command, appId: bridge.identity.appId });
    },
    close() {
      const current = connection;
      connection = null;
      void current?.then(c => c.close(), () => {});
    },
  };
}
