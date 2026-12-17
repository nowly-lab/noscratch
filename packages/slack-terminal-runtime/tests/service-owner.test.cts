import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { z } from "zod";
import {
  ensureService,
  stopService,
  statusService,
  probeIdentity,
  serviceLabel,
  launchAgentConfiguration,
  acquireProfileLock,
  createLaunchAgent,
  type Exec,
  type LaunchAgent,
} from "../src/service-owner.cjs";
import type { FileSystem } from "../src/descriptor.cjs";
import type { Pty, PtyExit } from "../src/types.cjs";
import { serve, type Service } from "../../../apps/local-server/src/main.cjs";
import { runCli } from "../../../apps/local-server/src/cli.cjs";
const LockOwner = z.looseObject({ pid: z.unknown().optional(), token: z.unknown().optional() });
const LaunchReceipt = z.looseObject({ plistPath: z.string() });
const ExtensionConnection = z.looseObject({ deviceToken: z.string() });
const CliError = z.looseObject({ code: z.unknown().optional() });
const errorCode = (error: unknown): unknown =>
  typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
const noRemove = async () => {};
const fakePty = (): Pty => ({
  write() {},
  resize() {},
  onData() {},
  onExit() {},
  kill() {},
});
function fixture(t: TestContext) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "service-owner-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  let count = 0,
    service: Service | undefined;
  const launchAgent: LaunchAgent = {
    remove: noRemove,
    async start() {
      count++;
      service = await serve({
        profile,
        staticRoot: profile,
        defaultCwd: profile,
        spawnPty: fakePty,
        spawnReply: fakePty,
      });
    },
  };
  t.after(async () => service?.stop());
  return { profile, launchAgent, count: () => count };
}
test("interrupted reclaim marker bounds release and retains the owned lock unchanged", async (t) => {
  const f = fixture(t);
  const release = await acquireProfileLock({
    profile: f.profile,
    timeoutMs: 20,
  });
  const directory = path.join(f.profile, "service.lock");
  const marker = path.join(directory, "reclaim");
  const owner = fs.readFileSync(path.join(directory, "owner.json"), "utf8");
  fs.mkdirSync(marker, { mode: 0o700 });
  const settled = release().then(
    () => "RELEASED",
    (error: unknown) => errorCode(error),
  );
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([
    settled,
    new Promise<string>((resolve) => {
      watchdog = setTimeout(() => {
        fs.rmdirSync(marker);
        resolve("UNBOUNDED_RELEASE");
      }, 150);
    }),
  ]);
  clearTimeout(watchdog);
  await settled;
  assert.equal(result, "PROFILE_LOCKED");
  assert.equal(fs.existsSync(marker), true);
  assert.equal(
    fs.readFileSync(path.join(directory, "owner.json"), "utf8"),
    owner,
  );
});
test("dead-lock reclamation cannot strand an ownerless lock between removing the marker and directory", async (t) => {
  const f = fixture(t),
    directory = path.join(f.profile, "service.lock");
  // The pid of an already exited child process.
  const deadPid = spawnSync(process.execPath, ["--version"]).pid;
  fs.mkdirSync(directory, { mode: 0o700 });
  fs.writeFileSync(
    path.join(directory, "owner.json"),
    JSON.stringify({ pid: deadPid, token: "dead-owner" }),
    { mode: 0o600 },
  );
  const injected: FileSystem = {
    ...fs,
    rmdirSync(file: fs.PathLike, options?: fs.RmDirOptions) {
      const result = fs.rmdirSync(file, options);
      if (file === path.join(directory, "reclaim"))
        fs.mkdirSync(file, { mode: 0o700 });
      return result;
    },
  };
  const release = await acquireProfileLock({
    profile: f.profile,
    fs: injected,
    timeoutMs: 50,
  });
  const owner = LockOwner.parse(JSON.parse(
    fs.readFileSync(path.join(directory, "owner.json"), "utf8"),
  ));
  assert.equal(owner.pid, process.pid);
  assert.notEqual(owner.token, "dead-owner");
  await release();
  assert.equal(fs.existsSync(directory), false);
});
test("a timed-out deferred launch cannot activate after explicit stop, and a later explicit start remains valid", async (t) => {
  const f = fixture(t);
  let resume: (() => void) | undefined,
    complete: ((value: unknown) => void) | undefined,
    late: Service | undefined,
    oldGeneration: string | undefined,
    signal: AbortSignal | undefined;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const finished = new Promise<unknown>((resolve) => {
    complete = resolve;
  });
  t.after(async () => late?.stop());
  const launchAgent: LaunchAgent = {
    remove: noRemove,
    async start({ startupGeneration, signal: attemptSignal }) {
      oldGeneration = startupGeneration;
      signal = attemptSignal;
      await gate;
      try {
        late = await serve({
          profile: f.profile,
          staticRoot: f.profile,
          defaultCwd: f.profile,
          spawnPty: fakePty,
          startupGeneration,
        });
        complete?.("STARTED");
      } catch (error) {
        complete?.(errorCode(error));
        throw error;
      }
    },
  };
  await assert.rejects(
    ensureService({ ...f, launchAgent, explicitStart: true, timeoutMs: 20 }),
    { code: "START_TIMEOUT" },
  );
  assert.equal(signal?.aborted, true);
  await assert.rejects(
    serve({
      profile: f.profile,
      staticRoot: f.profile,
      defaultCwd: f.profile,
      spawnPty: fakePty,
      startupGeneration: oldGeneration,
    }),
    { code: "START_CANCELLED" },
  );
  await stopService(f);
  resume?.();
  assert.equal(await finished, "STOPPED");
  assert.equal(await statusService(f), null);
  assert.equal(
    (await ensureService({ ...f, explicitStart: true })).protocolVersion,
    2,
  );
  await assert.rejects(
    serve({
      profile: f.profile,
      staticRoot: f.profile,
      defaultCwd: f.profile,
      spawnPty: fakePty,
      startupGeneration: oldGeneration,
    }),
    { code: "START_CANCELLED" },
  );
});
test("shutdown completion settles with its release error while preserving an ambiguous running lock", async (t) => {
  const f = fixture(t),
    service = await serve({
      profile: f.profile,
      staticRoot: f.profile,
      defaultCwd: f.profile,
      spawnPty: fakePty,
      // Also bounds the identity probe; 15 ms timed out on a loaded machine.
      timeoutMs: 250,
    });
  const directory = path.join(f.profile, "service-running.lock");
  fs.mkdirSync(path.join(directory, "reclaim"), { mode: 0o700 });
  const completion = service.closed.then(
    () => "CLOSED",
    (error: unknown) => errorCode(error),
  );
  await assert.rejects(service.stop(), { code: "PROFILE_LOCKED" });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    completion,
    new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve("PENDING"), 40);
    }),
  ]);
  clearTimeout(timer);
  assert.equal(outcome, "PROFILE_LOCKED");
  assert.equal(fs.existsSync(path.join(directory, "reclaim")), true);
});
test("LaunchAgent ProgramArguments retain the originating generation through CLI when an old invocation resumes during a newer start", async (t) => {
  const f = fixture(t);
  let oldArgs: string[],
    resumeOld: (() => void) | undefined,
    oldDone: ((code: number) => void) | undefined,
    newReady: (() => void) | undefined,
    resumeNew: (() => void) | undefined,
    newService: Service | undefined,
    oldPublished = false,
    oldError = "";
  const oldGate = new Promise<void>((resolve) => {
    resumeOld = resolve;
  });
  const oldFinished = new Promise<number>((resolve) => {
    oldDone = resolve;
  });
  const newEntered = new Promise<void>((resolve) => {
    newReady = resolve;
  });
  const newGate = new Promise<void>((resolve) => {
    resumeNew = resolve;
  });
  t.after(async () => newService?.stop());
  const oldLauncher: LaunchAgent = {
    remove: noRemove,
    async start({ startupGeneration }) {
      if (startupGeneration === undefined) throw Error("startup generation missing");
      oldArgs = launchAgentConfiguration({
        profile: f.profile,
        nodePath: process.execPath,
        launcherPath: path.resolve(
          __dirname,
          "../../../apps/local-server/src/cli.cjs",
        ),
        startupGeneration,
        installationId: "fixture-installation",
      }).ProgramArguments.slice(2);
      await oldGate;
      const code = await runCli(oldArgs, {
        signals: false,
        spawnPty: fakePty,
        defaultCwd: f.profile,
        staticRoot: f.profile,
        stdout: { write() {} },
        stderr: {
          write(value: string) {
            oldError += value;
          },
        },
        serve: async (options) => {
          const service = await serve(options);
          oldPublished = true;
          setImmediate(() => {
            void service.stop();
          });
          return service;
        },
      });
      oldDone?.(code);
    },
  };
  await assert.rejects(
    ensureService({
      ...f,
      launchAgent: oldLauncher,
      explicitStart: true,
      timeoutMs: 20,
    }),
    { code: "START_TIMEOUT" },
  );
  await stopService(f);
  const newStart = ensureService({
    ...f,
    explicitStart: true,
    launchAgent: {
      remove: noRemove,
      async start(options) {
        newReady?.();
        await newGate;
        newService = await serve({
          profile: f.profile,
          staticRoot: f.profile,
          defaultCwd: f.profile,
          spawnPty: fakePty,
          startupGeneration: options.startupGeneration,
        });
      },
    },
  });
  await newEntered;
  resumeOld?.();
  const oldCode = await oldFinished;
  resumeNew?.();
  await newStart;
  assert.equal(oldPublished, false);
  assert.equal(oldCode, 1);
  assert.equal(CliError.parse(JSON.parse(oldError)).code, "START_CANCELLED");
});
test("production LaunchAgent adapter binds argv to its startup generation and replaces only its stopped owned job", async (t) => {
  const f = fixture(t),
    nodePath = path.join(f.profile, "bundled-node"),
    launcherPath = path.join(f.profile, "launcher.cjs"),
    installationId = "fixture-installation";
  fs.writeFileSync(nodePath, "fixture", { mode: 0o700 });
  fs.writeFileSync(launcherPath, "fixture", { mode: 0o600 });
  fs.writeFileSync(
    path.join(f.profile, "service-install.json"),
    JSON.stringify({ version: 1, installationId, nodePath, launcherPath }),
    { mode: 0o600 },
  );
  const calls: { file: string; args: string[]; options: Parameters<Exec>[2] }[] = [];
  let loaded: string | null = null,
    foreign = false,
    running = false;
  const exec: Exec = async (file, args, options) => {
    calls.push({ file, args, options });
    if (args[0] === "print") {
      if (!loaded)
        throw Object.assign(Error("Could not find service"), { code: 113 });
      return {
        stdout: `path = ${foreign ? "/foreign/job.plist" : loaded}\nprogram = ${nodePath}\nSLACK_TERMINAL_INSTALLATION_ID => ${installationId}\n${running ? "pid = 12345\n" : ""}`,
      };
    }
    if (args[0] === "bootout") {
      loaded = null;
      return { stdout: "" };
    }
    if (args[0] === "bootstrap") {
      loaded = args[2];
      return { stdout: "" };
    }
    return { stdout: "" };
  };
  const adapter = createLaunchAgent({
    exec,
    platform: "darwin",
    uid: () => 123,
  });
  const authorize = (generation: string) =>
    fs.writeFileSync(
      path.join(f.profile, "service-start.json"),
      JSON.stringify({
        generation,
        expiresAt: Date.now() + 10000,
        cancelled: false,
      }),
      { mode: 0o600 },
    );
  authorize("first-generation");
  await adapter.start({
    profile: f.profile,
    startupGeneration: "first-generation",
  });
  const firstReceipt = LaunchReceipt.parse(JSON.parse(
    fs.readFileSync(path.join(f.profile, "service-launch.json"), "utf8"),
  ));
  assert.match(
    fs.readFileSync(firstReceipt.plistPath, "utf8"),
    /<string>--startup-generation<\/string>\s*<string>first-generation<\/string>/,
  );
  authorize("second-generation");
  await adapter.start({
    profile: f.profile,
    startupGeneration: "second-generation",
  });
  assert.deepEqual(
    calls.map((call) => call.args[0]),
    [
      "print",
      "bootstrap",
      "kickstart",
      "print",
      "bootout",
      "bootstrap",
      "kickstart",
    ],
  );
  assert.ok(calls.every((call) => call.file === "/bin/launchctl"));
  assert.ok(calls.every((call) => !call.args.includes("setenv")));
  authorize("third-generation");
  foreign = true;
  let count = calls.length;
  await assert.rejects(
    adapter.start({
      profile: f.profile,
      startupGeneration: "third-generation",
    }),
    { code: "SERVICE_OWNERSHIP" },
  );
  assert.deepEqual(
    calls.slice(count).map((call) => call.args[0]),
    ["print"],
  );
  foreign = false;
  running = true;
  count = calls.length;
  await assert.rejects(
    adapter.start({
      profile: f.profile,
      startupGeneration: "third-generation",
    }),
    { code: "PROFILE_LOCKED" },
  );
  assert.deepEqual(
    calls.slice(count).map((call) => call.args[0]),
    ["print"],
  );
});
test("release never removes a replacement live owner's lock and a reused live PID is not reclaimed", async (t) => {
  const f = fixture(t);
  const release = await acquireProfileLock({
    profile: f.profile,
    timeoutMs: 20,
  });
  const directory = path.join(f.profile, "service.lock");
  const replacement = JSON.stringify({
    pid: process.pid,
    token: "another-live-owner",
  });
  fs.writeFileSync(path.join(directory, "owner.json"), replacement, {
    mode: 0o600,
  });
  await release();
  assert.equal(
    fs.readFileSync(path.join(directory, "owner.json"), "utf8"),
    replacement,
  );
  await assert.rejects(
    acquireProfileLock({ profile: f.profile, timeoutMs: 20 }),
    { code: "PROFILE_LOCKED" },
  );
  assert.equal(
    fs.readFileSync(path.join(directory, "owner.json"), "utf8"),
    replacement,
  );
});
test("concurrentStartAndForeignPid: starts converge, stale identity is never killed and explicit stop suppresses native restart", async (t) => {
  const f = fixture(t);
  const stale = {
    protocolVersion: 2,
    minProtocolVersion: 2,
    maxProtocolVersion: 2,
    instanceId: "foreign",
    endpoint: "ws://127.0.0.1:1/terminal",
    mcpEndpoint: null,
    publicKey: Buffer.alloc(32).toString("base64"),
    pid: process.pid,
    capabilities: ["terminal"],
  };
  fs.writeFileSync(
    path.join(f.profile, "service.json"),
    JSON.stringify(stale),
    { mode: 0o600 },
  );
  const [a, b] = await Promise.all([
    ensureService({ ...f, explicitStart: true }),
    ensureService({ ...f, explicitStart: true }),
  ]);
  assert.equal(a.instanceId, b.instanceId);
  assert.notEqual(a.instanceId, "foreign");
  assert.equal(f.count(), 1);
  assert.equal((await statusService(f))?.instanceId, a.instanceId);
  assert.equal(process.kill(process.pid, 0), true);
  await stopService(f);
  await assert.rejects(ensureService({ ...f, explicitStart: false }), {
    code: "STOPPED",
  });
  assert.equal(f.count(), 1);
  assert.equal(await statusService(f), null);
  assert.equal(
    (await ensureService({ ...f, explicitStart: true })).protocolVersion,
    2,
  );
  assert.equal(f.count(), 2);
});
test("same UID separate profiles cannot adopt each other even with a copied descriptor", async (t) => {
  const a = fixture(t),
    b = fixture(t);
  const descriptor = await ensureService({ ...a, explicitStart: true });
  fs.writeFileSync(
    path.join(b.profile, "service.json"),
    JSON.stringify(descriptor),
    { mode: 0o600 },
  );
  assert.equal(await statusService(b), null);
  await stopService(b);
  assert.equal((await statusService(a))?.instanceId, descriptor.instanceId);
  const other = await ensureService({ ...b, explicitStart: true });
  assert.notEqual(other.instanceId, descriptor.instanceId);
  await stopService(b);
  assert.equal((await statusService(a))?.instanceId, descriptor.instanceId);
});
test("extension credential cannot issue management stop and duplicate foreground serve cannot overwrite identity", async (t) => {
  const f = fixture(t),
    descriptor = await ensureService({ ...f, explicitStart: true });
  const extension = ExtensionConnection.parse(JSON.parse(
    fs.readFileSync(path.join(f.profile, "extension-connection.json"), "utf8"),
  ));
  assert.equal(
    await probeIdentity({
      descriptor,
      credential: extension.deviceToken,
      command: "service-stop",
    }),
    null,
  );
  assert.equal((await statusService(f))?.instanceId, descriptor.instanceId);
  await assert.rejects(
    serve({
      profile: f.profile,
      staticRoot: f.profile,
      defaultCwd: f.profile,
      spawnPty: fakePty,
      timeoutMs: 30,
    }),
    { code: "PROFILE_LOCKED" },
  );
  assert.equal((await statusService(f))?.instanceId, descriptor.instanceId);
  assert.equal(
    fs.statSync(path.join(f.profile, "service.json")).mode & 0o777,
    0o600,
  );
});
test("a blocked launch adapter reaches the startup deadline and releases the transaction lock", async (t) => {
  const f = fixture(t);
  await assert.rejects(
    ensureService({
      ...f,
      explicitStart: true,
      timeoutMs: 30,
      launchAgent: { remove: noRemove, start: () => new Promise(() => {}) },
    }),
    { code: "START_TIMEOUT" },
  );
  assert.equal(fs.existsSync(path.join(f.profile, "service.lock")), false);
  assert.equal(
    (await ensureService({ ...f, explicitStart: true })).protocolVersion,
    2,
  );
});
test("a locked profile times out without spawning or deleting the lock", async (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.profile, "service.lock"), { mode: 0o700 });
  await assert.rejects(
    ensureService({ ...f, explicitStart: true, timeoutMs: 30 }),
    { code: "PROFILE_LOCKED" },
  );
  assert.equal(f.count(), 0);
  assert.equal(fs.existsSync(path.join(f.profile, "service.lock")), true);
});
test("a failed lock owner write releases only the newly acquired lock", async (t) => {
  const f = fixture(t),
    injected: FileSystem = {
      ...fs,
      writeFileSync(file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) {
        if (String(file).includes("owner.json"))
          throw Object.assign(Error("Disk full"), { code: "ENOSPC" });
        return fs.writeFileSync(file, data, options);
      },
    };
  await assert.rejects(
    ensureService({ ...f, fs: injected, explicitStart: true }),
    { code: "ENOSPC" },
  );
  assert.equal(fs.existsSync(path.join(f.profile, "service.lock")), false);
});
test("unverified ports are not adopted or stopped; startup is bounded and no descriptor is fabricated", async (t) => {
  const f = fixture(t);
  let stopped = 0;
  const launchAgent: LaunchAgent = { remove: noRemove, async start() {} };
  await assert.rejects(
    ensureService({
      ...f,
      launchAgent,
      timeoutMs: 40,
      explicitStart: true,
      probeIdentity: async () => {
        stopped++;
        return null;
      },
    }),
    { code: "START_TIMEOUT" },
  );
  assert.equal(fs.existsSync(path.join(f.profile, "service.json")), false);
  await stopService({ ...f, probeIdentity: async () => null });
  assert.equal(stopped, 0);
});
test("LaunchAgent configuration has stable default label, profile-specific labels and no login/keepalive restart", () => {
  const defaultProfile = path.join(
    os.homedir(),
    "Library/Application Support/Slack Terminal",
  );
  assert.equal(serviceLabel(defaultProfile), "com.nowly.slack-terminal.server");
  assert.notEqual(
    serviceLabel("/tmp/profile-a"),
    serviceLabel("/tmp/profile-b"),
  );
  const config = launchAgentConfiguration({
    profile: "/tmp/profile-a",
    nodePath: "/absolute/node",
    launcherPath: "/stable/bin/slack-terminal.cjs",
    startupGeneration: "fixture-generation",
    installationId: "fixture-installation",
  });
  assert.equal(config.RunAtLoad, false);
  assert.equal(config.KeepAlive, false);
  assert.equal(config.ProgramArguments[0], "/absolute/node");
  assert.deepEqual(config.ProgramArguments.slice(-2), [
    "--startup-generation",
    "fixture-generation",
  ]);
  assert.throws(() =>
    launchAgentConfiguration({
      profile: "/tmp/a",
      nodePath: "node",
      launcherPath: "/bin/launcher",
      startupGeneration: "fixture-generation",
      installationId: "fixture-installation",
    }),
  );
});
test("service stops accepting requests and gracefully stops only owned children, forcing survivors after 5 seconds", async (t) => {
  const f = fixture(t),
    signals: (string | undefined)[] = [];
  let exit: ((event: PtyExit) => void) | undefined;
  const service = await serve({
    profile: f.profile,
    staticRoot: f.profile,
    defaultCwd: f.profile,
    spawnPty: () => ({
      write() {},
      resize() {},
      onData() {},
      onExit(fn) {
        exit = fn;
      },
      kill(signal) {
        signals.push(signal);
        if (signal === "SIGKILL") exit?.({ exitCode: 137 });
      },
    }),
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const created = await service.runtime.manager.request("client", {
    op: "create",
    appId: service.descriptor.instanceId,
    requestId: "owned",
    cwd: f.profile,
    title: "Owned",
  });
  assert.equal(created.ok, true);
  let completed = false;
  const stopped = service.stop().then(() => {
    completed = true;
  });
  for (let i = 0; i < 10 && signals.length === 0; i++)
    await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(signals, ["SIGTERM"]);
  assert.equal(service.runtime.server.status().running, false);
  assert.equal(completed, false);
  t.mock.timers.tick(4999);
  assert.deepEqual(signals, ["SIGTERM"]);
  t.mock.timers.tick(1);
  await stopped;
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(completed, true);
});
