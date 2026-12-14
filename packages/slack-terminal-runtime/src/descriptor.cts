import * as nodeFs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { failure, errorCode } from "./errors.cjs";
export { failure };
export type FileSystem = typeof nodeFs;
export const Descriptor = z.strictObject({
  protocolVersion: z.literal(2),
  minProtocolVersion: z.literal(2),
  maxProtocolVersion: z.literal(2),
  instanceId: z.string().min(1).max(128),
  endpoint: z.string().refine((value) => {
    try {
      const u = new URL(value);
      return (
        u.protocol === "ws:" &&
        u.hostname === "127.0.0.1" &&
        !!u.port &&
        u.pathname === "/terminal" &&
        !u.username &&
        !u.password &&
        !u.search &&
        !u.hash
      );
    } catch {
      return false;
    }
  }),
  mcpEndpoint: z.string().url().nullable(),
  publicKey: z.string().regex(/^[A-Za-z0-9+/]{43}=$/),
  pid: z.number().int().positive(),
  capabilities: z.array(z.string()).max(64),
});
export type ServiceDescriptor = z.infer<typeof Descriptor>;
export function privateProfile(profile: string, fs: FileSystem = nodeFs): string {
  if (!path.isAbsolute(profile))
    throw failure("UNSAFE_PROFILE", "Profile must be absolute");
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  const info = fs.lstatSync(profile);
  if (
    info.isSymbolicLink() ||
    !info.isDirectory() ||
    (process.getuid && info.uid !== process.getuid())
  )
    throw failure("UNSAFE_PROFILE", "Profile must be an owned directory");
  fs.chmodSync(profile, 0o700);
  return profile;
}
export function readPrivate(file: string, fs: FileSystem = nodeFs): string | null {
  let info;
  try {
    info = fs.lstatSync(file);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
  if (
    info.isSymbolicLink() ||
    !info.isFile() ||
    info.size > 1024 * 1024 ||
    (process.getuid && info.uid !== process.getuid())
  )
    throw failure(
      "UNSAFE_PROFILE",
      "Unsafe private file: " + path.basename(file),
    );
  return fs.readFileSync(file, "utf8");
}
// Non-string values are persisted as JSON.
export function atomicWrite(file: string, value: unknown, fs: FileSystem = nodeFs): void {
  readPrivate(file, fs);
  const temp = file + "." + randomUUID();
  try {
    fs.writeFileSync(
      temp,
      typeof value === "string" ? value : JSON.stringify(value),
      { flag: "wx", mode: 0o600 },
    );
    fs.renameSync(temp, file);
  } finally {
    try {
      fs.unlinkSync(temp);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
  }
}
export function readDescriptor(profile: string, fs: FileSystem = nodeFs): ServiceDescriptor | null {
  const value = readPrivate(path.join(profile, "service.json"), fs);
  if (value === null) return null;
  try {
    return Descriptor.parse(JSON.parse(value));
  } catch {
    return null;
  }
}
export function writeDescriptor(profile: string, value: ServiceDescriptor, fs: FileSystem = nodeFs): void {
  atomicWrite(path.join(profile, "service.json"), Descriptor.parse(value), fs);
}
