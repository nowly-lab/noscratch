import * as nodeFs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import WebSocket from "ws";
import { z } from "zod";
import {
  privateProfile,
  readPrivate,
  readDescriptor,
  atomicWrite,
  writeDescriptor,
  failure,
  type FileSystem,
  type ServiceDescriptor,
} from "./descriptor.cjs";
import { managementCredential } from "./settings.cjs";
import { nacl, b64, bytes, seal, open } from "./crypto.cjs";
import { errorCode, errorMessage } from "./errors.cjs";
import { MANAGEMENT_FRAME_BYTES } from "./contracts.cjs";
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
// Reads one property of an untrusted parsed JSON value (undefined for primitives).
const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
const rawCode = (error: unknown): unknown => field(error, "code");
// Authenticated management responses; extra fields are relayed unchanged.
export const ServiceIdentity = z.looseObject({
  instanceId: z.string(),
  publicKey: z.string(),
  endpoint: z.string(),
  protocolVersion: z.unknown().optional(),
  minProtocolVersion: z.unknown().optional(),
  maxProtocolVersion: z.unknown().optional(),
  capabilities: z.unknown().optional(),
  status: z.unknown().optional(),
});
export type ServiceIdentity = z.infer<typeof ServiceIdentity>;
const ManagementFrame = z.looseObject({ type: z.unknown().optional(), challenge: z.unknown().optional(), appId: z.unknown().optional(), id: z.unknown().optional(), response: z.unknown().optional() });
const ManagementResponse = z.looseObject({ ok: z.unknown().optional(), value: z.unknown().optional() });
// A descriptor or a previously authenticated identity names the probe target.
export type ProbeTarget = { instanceId: string; publicKey: string; endpoint: string };
export type ProbeRequest = {
  profile?: string;
  descriptor: ProbeTarget;
  credential: string | null;
  command?: string;
  timeoutMs?: number;
};
export type Probe = (request: ProbeRequest) => Promise<ServiceIdentity | null>;
export type LaunchStart = {
  profile: string;
  startupGeneration?: string;
  signal?: AbortSignal;
  removeOnly?: boolean;
  label?: string;
  nodePath?: string;
};
export type LaunchAgent = {
  remove(input: { profile: string }): Promise<void>;
  start(input: LaunchStart): Promise<void>;
};
export type ExecResult = { stdout: string };
export type Exec = (file: string, args: string[], options: { timeout: number; signal?: AbortSignal }) => Promise<ExecResult>;
export const defaultProfile = (): string =>
  path.join(os.homedir(), "Library/Application Support/Slack Terminal");
export function serviceLabel(profile: string): string {
  return (
    "com.nowly.slack-terminal.server" +
    (profile === defaultProfile()
      ? ""
      : "." + createHash("sha256").update(profile).digest("hex").slice(0, 16))
  );
}
export type LaunchAgentInput = {
  profile: string;
  nodePath: string;
  launcherPath: string;
  startupGeneration: string;
  installationId: string;
};
export function launchAgentConfiguration({
  profile,
  nodePath,
  launcherPath,
  startupGeneration,
  installationId,
}: LaunchAgentInput) {
  if (
    ![profile, nodePath, launcherPath].every(
      (value) => typeof value === "string" && path.isAbsolute(value),
    )
  )
    throw Error(
      "LaunchAgent requires absolute profile, Node and launcher paths",
    );
  if (
    !validLaunchIdentity(startupGeneration) ||
    !validLaunchIdentity(installationId)
  )
    throw Error("LaunchAgent requires installation and startup identities");
  return {
    Label: serviceLabel(profile),
    ProgramArguments: [
      nodePath,
      launcherPath,
      "serve",
      "--profile",
      profile,
      "--startup-generation",
      startupGeneration,
    ],
    EnvironmentVariables: { SLACK_TERMINAL_INSTALLATION_ID: installationId },
    RunAtLoad: false,
    KeepAlive: false,
    ProcessType: "Background",
    WorkingDirectory: profile,
  };
}
const validLaunchIdentity = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9-]{1,128}$/.test(value);
const xml = (value: string): string =>
  value.replace(
    /[&<>"']/g,
    (character): string =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&apos;",
      })[character] ?? character,
  );
type PlistValue = string | boolean | PlistValue[] | { [key: string]: PlistValue };
function launchAgentPlist(config: PlistValue): string {
  const encode = (value: PlistValue): string => {
    if (typeof value === "string") return "<string>" + xml(value) + "</string>";
    if (typeof value === "boolean") return value ? "<true/>" : "<false/>";
    if (Array.isArray(value))
      return "<array>" + value.map(encode).join("") + "</array>";
    return (
      "<dict>" +
      Object.entries(value)
        .map(([key, entry]) => "<key>" + xml(key) + "</key>" + encode(entry))
        .join("") +
      "</dict>"
    );
  };
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">' +
    encode(config) +
    "</plist>\n"
  );
}
const currentUid = (): number => {
  if (!process.getuid) throw TypeError("process.getuid is not a function");
  return process.getuid();
};
export function createLaunchAgent({
  fs = nodeFs,
  exec = promisify(execFile),
  platform = process.platform,
  uid = currentUid,
}: { fs?: FileSystem; exec?: Exec; platform?: string; uid?: () => number } = {}): LaunchAgent {
  return {
    async remove({ profile }) {
      return this.start({ profile, removeOnly: true });
    },
    async start({ profile, startupGeneration, signal, removeOnly = false }) {
      if (platform !== "darwin")
        throw failure(
          "SERVICE_UNAVAILABLE",
          "User LaunchAgent requires macOS; use serve for a foreground server",
        );
      privateProfile(profile, fs);
      const raw = readPrivate(path.join(profile, "service-install.json"), fs);
      if (raw === null)
        throw failure(
          "SERVICE_UNAVAILABLE",
          "Noscratch stable runtime installation metadata is missing",
        );
      const installed: unknown = JSON.parse(raw),
        nodePath = field(installed, "nodePath"),
        launcherPath = field(installed, "launcherPath"),
        installationId = field(installed, "installationId");
      if (field(installed, "version") !== 1 || !validLaunchIdentity(installationId))
        throw failure(
          "SETTINGS_INVALID",
          "Invalid service installation metadata",
        );
      const root = fs.realpathSync(profile);
      for (const [file, access] of [
        [nodePath, fs.constants.X_OK],
        [launcherPath, fs.constants.R_OK],
      ] as const) {
        if (typeof file !== "string" || !path.isAbsolute(file))
          throw failure(
            "SETTINGS_INVALID",
            "Installed runtime paths must be absolute",
          );
        const relative = path.relative(root, fs.realpathSync(file)),
          info = fs.statSync(file);
        if (
          !relative ||
          relative === ".." ||
          relative.startsWith(".." + path.sep) ||
          path.isAbsolute(relative) ||
          !info.isFile() ||
          (process.getuid && info.uid !== process.getuid())
        )
          throw failure(
            "SERVICE_OWNERSHIP",
            "Installed runtime must be owned inside this profile",
          );
        fs.accessSync(file, access);
      }
      if (typeof nodePath !== "string" || typeof launcherPath !== "string")
        throw failure("SETTINGS_INVALID", "Installed runtime paths must be absolute");
      const target = `gui/${uid()}/${serviceLabel(profile)}`;
      const authorize = () => {
        if (signal?.aborted)
          throw failure("START_CANCELLED", "LaunchAgent startup was cancelled");
        if (removeOnly) return;
        serviceStartupGeneration({ profile, expected: startupGeneration, fs });
        if (!validLaunchIdentity(startupGeneration))
          throw failure(
            "START_CANCELLED",
            "LaunchAgent startup generation is required",
          );
      };
      const call = async (args: string[]) => {
        authorize();
        return exec("/bin/launchctl", args, { timeout: 10000, signal });
      };
      try {
        let loaded: string | undefined;
        try {
          loaded = (await call(["print", target])).stdout;
        } catch (error) {
          const code = rawCode(error);
          if (typeof code !== "number" || ![3, 113].includes(code)) throw error;
        }
        if (loaded !== undefined) {
          const receiptRaw = readPrivate(
            path.join(profile, "service-launch.json"),
            fs,
          );
          if (receiptRaw === null)
            throw failure(
              "SERVICE_OWNERSHIP",
              "Refusing to replace a LaunchAgent without owned configuration",
            );
          const receipt: unknown = JSON.parse(receiptRaw);
          const receiptGeneration = field(receipt, "startupGeneration");
          const expectedPath = path.join(
            profile,
            "launch-agents",
            serviceLabel(profile) + "." + receiptGeneration + ".plist",
          );
          if (
            field(receipt, "installationId") !== installationId ||
            !validLaunchIdentity(receiptGeneration) ||
            field(receipt, "plistPath") !== expectedPath
          )
            throw failure(
              "SERVICE_OWNERSHIP",
              "LaunchAgent ownership receipt does not match installation",
            );
          const expected = launchAgentPlist(
            launchAgentConfiguration({
              profile,
              nodePath,
              launcherPath,
              installationId,
              startupGeneration: receiptGeneration,
            }),
          );
          const actualPath = /^\s*path = (.+)$/m.exec(loaded)?.[1]?.trim();
          const actualProgram = /^\s*program = (.+)$/m
            .exec(loaded)?.[1]
            ?.trim();
          const actualInstallation =
            /^\s*SLACK_TERMINAL_INSTALLATION_ID\s*(?:=>|=)\s*(.+)$/m
              .exec(loaded)?.[1]
              ?.trim();
          if (
            readPrivate(expectedPath, fs) !== expected ||
            actualPath !== expectedPath ||
            actualProgram !== nodePath ||
            actualInstallation !== installationId
          )
            throw failure(
              "SERVICE_OWNERSHIP",
              "Loaded LaunchAgent is not the owned installed configuration",
            );
          if (/^\s*pid = [1-9][0-9]*\s*$/m.test(loaded))
            throw failure(
              "PROFILE_LOCKED",
              "Refusing to unload a running LaunchAgent without an authenticated completed shutdown",
            );
          await call(["bootout", target]);
        }
        if (removeOnly) return;
        authorize();
        if (!validLaunchIdentity(startupGeneration))
          throw failure("START_CANCELLED", "LaunchAgent startup generation is required");
        const directory = path.join(profile, "launch-agents");
        privateProfile(directory, fs);
        const plistPath = path.join(
          directory,
          serviceLabel(profile) + "." + startupGeneration + ".plist",
        );
        atomicWrite(
          plistPath,
          launchAgentPlist(
            launchAgentConfiguration({
              profile,
              nodePath,
              launcherPath,
              installationId,
              startupGeneration,
            }),
          ),
          fs,
        );
        atomicWrite(
          path.join(profile, "service-launch.json"),
          { installationId, startupGeneration, plistPath },
          fs,
        );
        await call(["bootstrap", `gui/${uid()}`, plistPath]);
        await call(["kickstart", target]);
      } catch (error) {
        if (
          [
            "SERVICE_OWNERSHIP",
            "PROFILE_LOCKED",
            "START_CANCELLED",
            "STOPPED",
            "UNSAFE_PROFILE",
            "SETTINGS_INVALID",
          ].includes(errorCode(error) ?? "")
        )
          throw error;
        if (signal?.aborted)
          throw failure("START_CANCELLED", "LaunchAgent startup was cancelled");
        throw failure(
          "SERVICE_UNAVAILABLE",
          "Cannot start owned Noscratch LaunchAgent: " + errorMessage(error),
        );
      }
    },
  };
}
const launchAgent = createLaunchAgent();
export async function acquireProfileLock({
  profile,
  name = "service.lock",
  timeoutMs = 10000,
  fs = nodeFs,
}: { profile: string; name?: string; timeoutMs?: number; fs?: FileSystem }): Promise<() => Promise<void>> {
  privateProfile(profile, fs);
  const directory = path.join(profile, name),
    token = randomUUID(),
    deadline = Date.now() + timeoutMs;
  while (true) {
    let acquired = false;
    try {
      fs.mkdirSync(directory, { mode: 0o700 });
      acquired = true;
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
    if (acquired) {
      try {
        atomicWrite(
          path.join(directory, "owner.json"),
          { pid: process.pid, token },
          fs,
        );
      } catch (error) {
        fs.rmdirSync(directory);
        throw error;
      }
      break;
    }
    let info;
    try {
      info = fs.lstatSync(directory);
    } catch (error) {
      if (errorCode(error) === "ENOENT") continue;
      throw error;
    }
    if (
      info.isSymbolicLink() ||
      !info.isDirectory() ||
      (process.getuid && info.uid !== process.getuid())
    ) {
      throw failure("UNSAFE_PROFILE", "Unsafe service lock");
    }
    // Reclaim only a provably dead owner. The nested reclaim lock prevents two
    // starters from removing each other's newly acquired transaction lock.
    const reclaim = path.join(directory, "reclaim");
    let reclaiming = false;
    try {
      fs.mkdirSync(reclaim, { mode: 0o700 });
      reclaiming = true;
      let owner: unknown;
      try {
        owner = JSON.parse(readPrivate(path.join(directory, "owner.json"), fs) ?? "null");
      } catch {}
      const pid = field(owner, "pid");
      if (typeof pid === "number" && Number.isInteger(pid) && pid > 0) {
        let dead = false;
        try {
          process.kill(pid, 0);
        } catch (error) {
          dead = errorCode(error) === "ESRCH";
        }
        if (dead) {
          // Keep the owner record and exclusive reclaim marker together until
          // the original lock name is atomically free for the next contender.
          const retired = directory + ".reclaimed." + randomUUID();
          fs.renameSync(directory, retired);
          reclaiming = false;
          fs.rmSync(retired, { recursive: true });
          continue;
        }
      }
    } catch (error) {
      if (!["EEXIST", "ENOENT"].includes(errorCode(error) ?? "")) throw error;
    } finally {
      if (reclaiming) fs.rmdirSync(reclaim);
    }
    if (Date.now() >= deadline)
      throw failure(
        "PROFILE_LOCKED",
        "Profile is locked by another service operation",
      );
    await sleep(Math.min(25, Math.max(1, deadline - Date.now())));
  }
  let releasing: Promise<void> | undefined;
  return () => {
    if (!releasing)
      releasing = (async () => {
        const reclaim = path.join(directory, "reclaim");
        const releaseDeadline = Date.now() + timeoutMs;
        while (true) {
          try {
            fs.mkdirSync(reclaim, { mode: 0o700 });
            break;
          } catch (error) {
            if (errorCode(error) === "ENOENT") return;
            if (errorCode(error) !== "EEXIST") throw error;
            if (Date.now() >= releaseDeadline)
              throw failure(
                "PROFILE_LOCKED",
                "Cannot release profile lock while reclamation is in progress",
              );
            await sleep(1);
          }
        }
        const current = readPrivate(path.join(directory, "owner.json"), fs);
        if (current && field(JSON.parse(current), "token") === token)
          fs.rmSync(directory, { recursive: true });
        else fs.rmdirSync(reclaim);
      })();
    return releasing;
  };
}
export async function probeIdentity({
  descriptor,
  credential,
  command = "service-status",
  timeoutMs = 500,
}: ProbeRequest): Promise<ServiceIdentity | null> {
  if (!credential) return null;
  return new Promise((resolve) => {
    let ws: WebSocket | undefined,
      ready = false,
      settled = false;
    const done = (result: ServiceIdentity | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws?.terminate();
      resolve(result);
    };
    const timer = setTimeout(() => done(null), Math.max(1, timeoutMs));
    try {
      const url = new URL(descriptor.endpoint);
      if (url.hostname !== "127.0.0.1" || url.protocol !== "ws:")
        return done(null);
      const keys = nacl.box.keyPair();
      const key = nacl.box.before(bytes(descriptor.publicKey, 32), keys.secretKey);
      const socket = new WebSocket(descriptor.endpoint, {
        origin: "http://" + url.host,
        handshakeTimeout: timeoutMs,
        // Management events (pending sends) reach this connection too.
        maxPayload: MANAGEMENT_FRAME_BYTES,
      });
      ws = socket;
      socket.on("error", () => done(null));
      socket.on("close", () => done(null));
      socket.on("open", () =>
        socket.send(
          JSON.stringify({ type: "hello", publicKey: b64(keys.publicKey) }),
        ),
      );
      socket.on("message", (raw) => {
        try {
          const message = ManagementFrame.parse(open(raw.toString(), key));
          if (message.type === "challenge" && !ready) {
            socket.send(
              seal(
                {
                  type: "auth",
                  challenge: message.challenge,
                  managementToken: credential,
                },
                key,
              ),
            );
            return;
          }
          if (message.type === "ready" && !ready) {
            if (message.appId !== descriptor.instanceId) return done(null);
            ready = true;
            socket.send(
              seal(
                {
                  type: "request",
                  n: 1,
                  id: "management",
                  command: { op: command, instanceId: descriptor.instanceId },
                },
                key,
              ),
            );
            return;
          }
          const response = ManagementResponse.safeParse(message.response);
          if (
            ready &&
            message.type === "response" &&
            message.id === "management" &&
            response.success &&
            response.data.ok
          ) {
            const actual = ServiceIdentity.safeParse(response.data.value);
            if (
              actual.success &&
              actual.data.instanceId === descriptor.instanceId &&
              actual.data.publicKey === descriptor.publicKey &&
              actual.data.endpoint === descriptor.endpoint
            )
              return done(actual.data);
          }
          done(null);
        } catch {
          done(null);
        }
      });
    } catch {
      done(null);
    }
  });
}
export async function statusService({
  profile = defaultProfile(),
  fs = nodeFs,
  probeIdentity: probe = probeIdentity,
  timeoutMs = 500,
}: { profile?: string; fs?: FileSystem; probeIdentity?: Probe; timeoutMs?: number } = {}): Promise<ServiceIdentity | null> {
  privateProfile(profile, fs);
  const descriptor = readDescriptor(profile, fs);
  if (!descriptor) return null;
  return probe({
    profile,
    descriptor,
    credential: managementCredential({ profile, fs }),
    timeoutMs,
  });
}
const ServiceStart = z.looseObject({ generation: z.string().max(128), expiresAt: z.number(), cancelled: z.boolean() });
type ServiceStart = z.infer<typeof ServiceStart>;
function readServiceStart(profile: string, fs: FileSystem = nodeFs): ServiceStart | null {
  const raw = readPrivate(path.join(profile, "service-start.json"), fs);
  if (raw === null) return null;
  const value = ServiceStart.safeParse(JSON.parse(raw));
  if (!value.success)
    throw failure("SETTINGS_INVALID", "Invalid service startup generation");
  return value.data;
}
export function serviceStartupGeneration({ profile, expected, fs = nodeFs }: { profile: string; expected?: string | null; fs?: FileSystem }): string | null {
  if (readServiceUpdate({profile, fs}))
    throw failure('UPDATE_PENDING', 'Runtime update is pending; installation or cancellation must finish first');
  if (readPrivate(path.join(profile, "runtime-installing.json"), fs) !== null)
    throw failure("INSTALLATION_IN_PROGRESS", "Complete or restore the interrupted runtime installation before starting");
  if (readPrivate(path.join(profile, "service-stopped.json"), fs) !== null)
    throw failure("STOPPED", "Noscratch service was explicitly stopped");
  const current = readServiceStart(profile, fs);
  if (
    (expected !== undefined && expected !== (current?.generation ?? null)) ||
    current?.cancelled ||
    (current && current.expiresAt <= Date.now())
  )
    throw failure(
      "START_CANCELLED",
      "Service startup generation is no longer authorized",
    );
  return current?.generation ?? null;
}
async function withServiceState<T>(
  { profile, fs = nodeFs, timeoutMs = 10000 }: { profile: string; fs?: FileSystem; timeoutMs?: number },
  run: () => T | PromiseLike<T>,
): Promise<T> {
  const release = await acquireProfileLock({
    profile,
    fs,
    timeoutMs,
    name: "service-state.lock",
  });
  try {
    return run();
  } finally {
    await release();
  }
}
export async function publishServiceDescriptor({
  profile,
  generation,
  descriptor,
  timeoutMs = 10000,
}: { profile: string; generation?: string | null; descriptor: ServiceDescriptor; timeoutMs?: number }): Promise<void> {
  return withServiceState({ profile, timeoutMs }, () => {
    serviceStartupGeneration({ profile, expected: generation });
    writeDescriptor(profile, descriptor);
  });
}
export type EnsureOptions = {
  profile?: string;
  explicitStart?: boolean;
  fs?: FileSystem;
  launchAgent?: LaunchAgent;
  probeIdentity?: Probe;
  timeoutMs?: number;
};
export async function ensureService(options: EnsureOptions = {}): Promise<ServiceIdentity> {
  const {profile = defaultProfile(), fs = nodeFs, timeoutMs = 10000} = options;
  const deadline = Date.now() + timeoutMs;
  const release = await acquireProfileLock({profile, fs, timeoutMs});
  try { return await ensureServiceOwned({...options, timeoutMs:Math.max(1, deadline-Date.now())}); }
  finally { await release(); }
}
// Caller owns service.lock for the complete startup transaction.
async function ensureServiceOwned({
  profile = defaultProfile(),
  explicitStart = false,
  fs = nodeFs,
  launchAgent: launcher = launchAgent,
  probeIdentity: probe = probeIdentity,
  timeoutMs = 10000,
}: EnsureOptions = {}): Promise<ServiceIdentity> {
  const deadline = Date.now() + timeoutMs;
  let startupGeneration: string | undefined,
    completed = false;
  const cancellation = new AbortController();
  try {
    if (readServiceUpdate({profile, fs})) throw failure('UPDATE_PENDING', 'Runtime update is pending; installation or cancellation must finish first');
    if (readPrivate(path.join(profile, 'runtime-installing.json'), fs) !== null)
      throw failure('INSTALLATION_IN_PROGRESS', 'Complete or restore the interrupted runtime installation before starting');
    const marker = path.join(profile, "service-stopped.json");
    if (!explicitStart && readPrivate(marker, fs) !== null)
      throw failure("STOPPED", "Noscratch service was explicitly stopped");
    if (explicitStart && readPrivate(marker, fs) !== null)
      fs.unlinkSync(marker);
    const running = await statusService({
      profile,
      fs,
      probeIdentity: probe,
      timeoutMs: Math.min(500, Math.max(1, deadline - Date.now())),
    });
    if (running) return running;
    const token = managementCredential({ profile, create: true, fs });
    const generation = randomUUID();
    startupGeneration = generation;
    await withServiceState({ profile, fs, timeoutMs }, () =>
      atomicWrite(
        path.join(profile, "service-start.json"),
        {
          generation,
          expiresAt: deadline,
          cancelled: false,
        },
        fs,
      ),
    );
    const launch = Promise.resolve().then(() =>
      launcher.start({
        profile,
        label: serviceLabel(profile),
        nodePath: process.execPath,
        startupGeneration: generation,
        signal: cancellation.signal,
      }),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        launch,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                failure(
                  "START_TIMEOUT",
                  "Service startup exceeded 10 second deadline",
                ),
              ),
            Math.max(1, deadline - Date.now()),
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    while (Date.now() < deadline) {
      const descriptor = readDescriptor(profile, fs);
      if (descriptor) {
        const identity = await probe({
          profile,
          descriptor,
          credential: token,
          timeoutMs: Math.min(500, Math.max(1, deadline - Date.now())),
        });
        if (identity) {
          completed = true;
          return identity;
        }
      }
      await sleep(Math.min(25, Math.max(1, deadline - Date.now())));
    }
    throw failure(
      "START_TIMEOUT",
      "Service did not authenticate before startup deadline",
    );
  } finally {
    if (startupGeneration && !completed) {
      cancellation.abort();
      await withServiceState({ profile, fs, timeoutMs }, () => {
        const current = readServiceStart(profile, fs);
        if (current?.generation === startupGeneration)
          atomicWrite(
            path.join(profile, "service-start.json"),
            { ...current, cancelled: true },
            fs,
          );
      });
    }
  }
}
export async function stopService({
  profile = defaultProfile(),
  fs = nodeFs,
  probeIdentity: probe = probeIdentity,
  timeoutMs = 10000,
}: { profile?: string; fs?: FileSystem; probeIdentity?: Probe; timeoutMs?: number } = {}): Promise<void> {
  const deadline = Date.now() + timeoutMs,
    release = await acquireProfileLock({ profile, timeoutMs, fs });
  try {
    await withServiceState({ profile, fs, timeoutMs }, () => {
      atomicWrite(
        path.join(profile, "service-stopped.json"),
        { stoppedAt: Date.now() },
        fs,
      );
      const current = readServiceStart(profile, fs);
      if (current)
        atomicWrite(
          path.join(profile, "service-start.json"),
          { ...current, cancelled: true },
          fs,
        );
    });
    const descriptor = await statusService({
      profile,
      fs,
      probeIdentity: probe,
    });
    if (!descriptor) return;
    const credential = managementCredential({ profile, fs });
    if (
      !(await probe({
        profile,
        descriptor,
        credential,
        command: "service-stop",
        timeoutMs: Math.max(1, deadline - Date.now()),
      }))
    )
      throw failure("STOP_FAILED", "Owned server did not acknowledge stop");
    // The listener closes before children drain. Wait for the owned server to
    // remove its descriptor after shutdown, rather than treating disconnect as
    // completed process cleanup.
    while (Date.now() < deadline) {
      if (readDescriptor(profile, fs)?.instanceId !== descriptor.instanceId)
        return;
      await sleep(25);
    }
    throw failure("STOP_TIMEOUT", "Owned server did not stop before deadline");
  } finally {
    await release();
  }
}
// Private persistent admission state deliberately has no timeout: reconnects
// must not resurrect an old artifact during the application replacement gap.
const launchIdentity = z.string().regex(/^[A-Za-z0-9-]{1,128}$/);
const ServiceUpdate = z.looseObject({
  version: z.literal(1),
  updateId: launchIdentity,
  instanceId: launchIdentity.nullable(),
  artifactId: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  createdAt: z.number(),
});
export type ServiceUpdate = z.infer<typeof ServiceUpdate>;
export function readServiceUpdate({profile = defaultProfile(), fs = nodeFs}: { profile?: string; fs?: FileSystem } = {}): ServiceUpdate | null {
  const raw = readPrivate(path.join(profile, 'service-update.json'), fs);
  if (raw === null) return null;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw failure('SETTINGS_INVALID', 'Invalid runtime update admission'); }
  const parsed = ServiceUpdate.safeParse(value);
  if (!parsed.success)
    throw failure('SETTINGS_INVALID', 'Invalid runtime update admission');
  return parsed.data;
}
function writeServiceUpdate({profile, fs, instanceId}: { profile: string; fs: FileSystem; instanceId: string | null }) {
  const installedRaw = readPrivate(path.join(profile, 'service-install.json'), fs);
  const installed: unknown = installedRaw === null ? null : JSON.parse(installedRaw);
  const barrier = {version:1, updateId:randomUUID(), instanceId,
    artifactId:field(installed, 'artifactId') || null, createdAt:Date.now()};
  atomicWrite(path.join(profile, 'service-update.json'), barrier, fs);
  return barrier;
}
// Cancellation is an explicit owner action, never an automatic timeout fallback.
// A caller holding an updateId must pass it; a different attempt cannot clear it.
export type ResumeOptions = EnsureOptions & { updateId?: string };
export async function resumeServiceUpdate(options: ResumeOptions = {}): Promise<ServiceIdentity | { status: 'stopped'; instanceId: null }> {
  const {profile = defaultProfile(), fs = nodeFs, timeoutMs = 10000, updateId} = options;
  const release = await acquireProfileLock({profile, fs, timeoutMs});
  try {
    const barrier = readServiceUpdate({profile, fs});
    if ((barrier && barrier.updateId !== updateId) || (updateId !== undefined && !barrier))
      throw failure('UPDATE_CHANGED', 'Runtime update admission belongs to another attempt');
    if (readPrivate(path.join(profile, 'runtime-installing.json'), fs) !== null)
      throw failure('INSTALLATION_IN_PROGRESS', 'Restore the interrupted runtime installation before resuming');
    if (barrier) {
      if (readDescriptor(profile, fs) || fs.existsSync(path.join(profile, 'service-running.lock')))
        throw failure('UPDATE_PENDING', 'Admitted runtime retirement is not confirmed; cannot resume');
      const installedRaw = readPrivate(path.join(profile, 'service-install.json'), fs);
      const artifactId = installedRaw === null ? null : field(JSON.parse(installedRaw), 'artifactId') || null;
      if (artifactId !== barrier.artifactId)
        throw failure('UPDATE_CHANGED', 'Runtime artifact changed since update admission; restore or complete activation');
      await withServiceState({profile, fs, timeoutMs}, () => fs.unlinkSync(path.join(profile, 'service-update.json')));
    }
    // Explicit STOPPED is independent of update admission and never cleared here.
    if (readPrivate(path.join(profile, 'service-stopped.json'), fs) !== null)
      return {status:'stopped',instanceId:null};
    return await ensureServiceOwned({...options, explicitStart:false});
  } finally { await release(); }
}
export const cancelServiceUpdate = resumeServiceUpdate;
// Consumer contract: ready => {status:'ready',instanceId:string|null,updateId:string};
// busy => {status:'busy',code:'BUSY',instanceId:string}. Busy leaves work intact.
// UNSUPPORTED means old/unreachable/unknown ownership or missing admission ack;
// UPDATE_CHANGED / UPDATE_TIMEOUT mean retirement was not confirmed. All errors
// defer installation; callers must never fall back to stop/kill or replay a send.
// A ready result means the exact authenticated service retired its descriptor
// AND running lock. The owner lock fences ensureService throughout. Never use
// service-stop here: it persists explicit STOPPED and can terminate active work.
export type UpdateAdmission =
  | { status: 'ready'; instanceId: string | null; updateId: string }
  | { status: 'busy'; code: 'BUSY'; instanceId: string };
export async function prepareServiceUpdate({
  profile = defaultProfile(), fs = nodeFs,
  probeIdentity: probe = probeIdentity, timeoutMs = 10000,
}: { profile?: string; fs?: FileSystem; probeIdentity?: Probe; timeoutMs?: number } = {}): Promise<UpdateAdmission> {
  const deadline = Date.now() + timeoutMs;
  const release = await acquireProfileLock({profile, fs, timeoutMs});
  try {
    const descriptor = readDescriptor(profile, fs);
    const runningLock = path.join(profile, 'service-running.lock');
    if (readPrivate(path.join(profile, 'runtime-installing.json'), fs) !== null)
      throw failure('INSTALLATION_IN_PROGRESS', 'Restore the interrupted runtime installation before updating');
    const existing = readServiceUpdate({profile, fs});
    if (existing) {
      if (descriptor || fs.existsSync(runningLock))
        throw failure('UPDATE_PENDING', 'Existing admitted service retirement is not confirmed');
      return {status:'ready',instanceId:existing.instanceId,updateId:existing.updateId};
    }
    if (!descriptor) {
      if (fs.existsSync(runningLock)) throw failure('UNSUPPORTED', 'Runtime state is unknown; update deferred');
      const barrier = await withServiceState({profile, fs, timeoutMs}, () => writeServiceUpdate({profile, fs, instanceId:null}));
      return {status:'ready',instanceId:null,updateId:barrier.updateId};
    }
    const credential = managementCredential({profile, fs});
    const request = (command: string) => probe({profile,descriptor,credential,command,timeoutMs:Math.max(1, Math.min(1000,deadline-Date.now()))});
    const identity = await request('service-status');
    const matches = (value: ServiceIdentity | null): value is ServiceIdentity => value?.instanceId === descriptor.instanceId && value.publicKey === descriptor.publicKey && value.endpoint === descriptor.endpoint;
    const capabilities = identity?.capabilities;
    if (!matches(identity) || !((typeof capabilities === 'string' || Array.isArray(capabilities)) && capabilities.includes('service-update-admission')))
      throw failure('UNSUPPORTED', 'Runtime cannot safely admit updates; update deferred');
    // One mutation only. A missing acknowledgement is ambiguous, never retried.
    const barrier = await withServiceState({profile, fs, timeoutMs}, () => writeServiceUpdate({profile, fs, instanceId:descriptor.instanceId}));
    const admitted = await request('service-prepare-update');
    if (!matches(admitted)) throw failure('UNSUPPORTED', 'Runtime did not acknowledge safe update admission');
    if (admitted.status === 'busy') {
      if (readServiceUpdate({profile, fs})?.updateId === barrier.updateId) fs.unlinkSync(path.join(profile, 'service-update.json'));
      return {status:'busy',code:'BUSY',instanceId:descriptor.instanceId};
    }
    if (admitted.status !== 'ready') throw failure('UNSUPPORTED', 'Runtime returned unknown update admission state');
    while (Date.now() < deadline) {
      const current = readDescriptor(profile, fs);
      if (current && current.instanceId !== descriptor.instanceId)
        throw failure('UPDATE_CHANGED', 'Runtime generation changed during update preparation');
      if (!current && !fs.existsSync(runningLock)) return {status:'ready',instanceId:descriptor.instanceId,updateId:barrier.updateId};
      await sleep(Math.min(25, Math.max(1,deadline-Date.now())));
    }
    throw failure('UPDATE_TIMEOUT', 'Runtime shutdown is not confirmed; update deferred');
  } finally { await release(); }
}

