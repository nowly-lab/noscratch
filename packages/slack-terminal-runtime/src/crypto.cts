// Adapted from Orca web-e2ee.ts: NaCl box.before + random nonce + box.after.
// Copyright (c) 2026 Lovecast Inc. MIT; see ORCA-LICENSE.txt.
import nacl from "tweetnacl";
export { nacl };
export const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
export function bytes(text: unknown, size?: number): Uint8Array {
  if (typeof text !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(text))
    throw Error("Invalid encoding");
  const b = Buffer.from(text, "base64");
  if (size && b.length !== size) throw Error("Invalid key");
  return new Uint8Array(b);
}
export function seal(value: unknown, key: Uint8Array): string {
  const nonce = nacl.randomBytes(24);
  return b64(
    Buffer.concat([
      Buffer.from(nonce),
      Buffer.from(nacl.box.after(Buffer.from(JSON.stringify(value)), nonce, key)),
    ]),
  );
}
// Decrypted frames are untrusted JSON; every caller validates the shape it expects.
export function open(text: string, key: Uint8Array): unknown {
  const b = bytes(text);
  if (b.length < 40) throw Error("Invalid frame");
  const value = nacl.box.open.after(b.slice(24), b.slice(0, 24), key);
  if (!value) throw Error("Invalid ciphertext");
  const parsed: unknown = JSON.parse(Buffer.from(value).toString());
  return parsed;
}
