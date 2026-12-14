export type CodedError = Error & { code: string };
export function failure(code: string, message: string): CodedError {
  return Object.assign(Error(message), { code });
}
// Thrown values are untrusted; read only the conventional string code/message.
export function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}
export function errorMessage(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("message" in error)) return undefined;
  return typeof error.message === "string" ? error.message : undefined;
}
