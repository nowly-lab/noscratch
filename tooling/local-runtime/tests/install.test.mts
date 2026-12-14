import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildRuntime, inventory, hash } from '../build.mts';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { get, json, serviceOwner, text } from './helpers.mts';
const run = promisify(execFile);
import { installRuntime } from '../install.mts';
import { createHash } from 'node:crypto';
// Independent Chromium GenerateIdForPath: sha256(path) first 16 bytes, hex 0-f -> a-p.
const pathId = (folder: string): string => createHash('sha256').update(folder).digest('hex').slice(0, 32).replace(/[0-9a-f]/g, d => String.fromCharCode(97 + parseInt(d, 16)));
test('activation preserves identity/settings and rolls back; live service stages', { timeout: 120000 }, async t => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'slack-install-')));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const artifact = path.join(temp, 'artifact'),
    profile = path.join(temp, 'profile');
  await buildRuntime({ out: artifact });
  await fs.mkdir(profile, { mode: 0o700 });
  const settings = JSON.stringify({ version: 1, folders: { T0EXAMPLE1: { name: 'nowly', path: temp } } });
  await fs.writeFile(path.join(profile, 'workspace-folders.json'), settings);
  const codexPath = path.join(temp, 'verified-nonstandard-cli');
  await fs.writeFile(codexPath, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const options = {
    artifact,
    profile,
    activate: true,
    registerHost: true,
    hostDirectory: path.join(temp, 'native-hosts'),
    home: temp,
    launchAgent: { remove: async () => {} },
    doctor: async () => ({ ok: true, codexPath, authenticated: true }),
  };
  const first = await installRuntime(options);
  assert.equal(first.status, 'active');
  const registration = json(await fs.readFile(path.join(options.hostDirectory, 'com.nowly.slack_terminal.json')));
  assert.equal(get(registration, 'path'), path.join(profile, 'bin/chrome-native-host'));
  assert.deepEqual(get(registration, 'allowed_origins'), [
    'chrome-extension://pjkdpflanamfnnagnjidmjgnlmflhpgn/',
    'chrome-extension://aegmikojilonbnbfahefjbgjeiofnimc/',
    `chrome-extension://${pathId(path.join(temp, 'Noscratch', 'Noscratch-Chrome'))}/`,
  ]);
  assert.equal((await fs.stat(path.join(profile, 'service-install.json'))).mode & 0o777, 0o600);
  assert.equal(
    get(await installRuntime({ ...options, legacySessionCheck: async () => true }), 'reason'),
    'LEGACY_SESSIONS_RUNNING',
  );
  assert.ok(first.backup);
  const serviceRecord = json(await fs.readFile(path.join(profile, 'service-install.json'))),
    open = json(await fs.readFile(path.join(profile, 'browser-bridge-install.json')));
  const service = { nodePath: text(serviceRecord, 'nodePath'), installationId: text(serviceRecord, 'installationId') };
  assert.equal(get(serviceRecord, 'installationId'), get(open, 'installationId'));
  assert.equal(get(serviceRecord, 'artifactId'), get(open, 'artifactId'));
  assert.equal(get(serviceRecord, 'nodePath'), get(open, 'nodePath'));
  assert.ok(service.nodePath.startsWith(profile));
  assert.ok(!service.nodePath.includes('.app'));
  assert.equal(
    get(json(await fs.readFile(path.join(profile, 'workspace-folders.json'))), 'folders', 'T0EXAMPLE1', 'path'),
    temp,
  );
  assert.equal(await fs.readFile(path.join(profile, 'workspace-folders.json.v1.bak'), 'utf8'), settings);
  const codexEvidence = await run(
    service.nodePath,
    [fileURLToPath(new URL('./fixtures/codex-path-child.mts', import.meta.url)), profile, first.release],
    { cwd: temp, env: { PATH: '', HOME: temp }, timeout: 15000 },
  );
  assert.equal(get(json(codexEvidence.stdout), 'codexPath'), codexPath);
  const before = await fs.readFile(path.join(profile, 'service-install.json'), 'utf8');
  await assert.rejects(
    installRuntime({
      ...options,
      healthCheck: async () => {
        throw Error('activation failed');
      },
    }),
    /activation failed/,
  );
  assert.equal(await fs.readFile(path.join(profile, 'service-install.json'), 'utf8'), before);
  const launcher = path.join(profile, 'bin/slack-terminal');
  const child = spawn(launcher, ['serve', '--profile', profile], {
    cwd: temp,
    env: { PATH: '', HOME: temp },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill());
  await new Promise<void>((resolve, reject) => {
    let text = '';
    const timer = setTimeout(() => reject(Error('Installed service timeout')), 15000);
    child.stdout.on('data', chunk => {
      text += chunk;
      if (text.includes('"event":"ready"')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', code => {
      clearTimeout(timer);
      reject(Error('service exit ' + code));
    });
  });
  const status = json(
    (await run(launcher, ['status', '--profile', profile], { env: { PATH: '', HOME: temp } })).stdout,
  );
  assert.equal(get(status, 'running'), true);
  const staged = await installRuntime(options);
  assert.equal(staged.status, 'staged');
  assert.equal(get(staged, 'reason'), 'SERVICE_RUNNING');
  await run(launcher, ['stop', '--profile', profile], { env: { PATH: '', HOME: temp } });
  await new Promise<void>(resolve => (child.exitCode !== null ? resolve() : child.once('exit', resolve)));
  const request = Buffer.from(JSON.stringify({ type: 'connect', protocolVersion: 2 })),
    header = Buffer.alloc(4);
  header.writeUInt32LE(request.length);
  const native = spawn(
    path.join(profile, 'bin/chrome-native-host'),
    [`chrome-extension://${pathId(path.join(temp, 'Noscratch', 'Noscratch-Chrome'))}/`],
    { env: { PATH: '', HOME: temp } },
  );
  const nativeResponse = new Promise<unknown>((resolve, reject) => {
    let bytes = Buffer.alloc(0);
    native.stdout.on('data', (data: Buffer) => {
      bytes = Buffer.concat([bytes, data]);
      if (bytes.length >= 4 && bytes.length >= 4 + bytes.readUInt32LE(0)) resolve(json(bytes.subarray(4)));
    });
    native.once('error', reject);
  });
  native.stdin.write(Buffer.concat([header, request]));
  assert.equal(get(await nativeResponse, 'code'), 'STOPPED');
  native.stdin.end();
  const second = path.join(temp, 'second');
  await fs.cp(artifact, second, { recursive: true, verbatimSymlinks: true });
  await fs.writeFile(path.join(second, 'release-test.txt'), 'next coherent release');
  const next = json(await fs.readFile(path.join(second, 'artifact.json')));
  const nextFiles = await inventory(second), nextHash = hash(JSON.stringify(nextFiles));
  if (typeof next !== 'object' || next === null) throw Error('Invalid artifact manifest');
  await fs.writeFile(path.join(second, 'artifact.json'), JSON.stringify({ ...next, files: nextFiles, artifactId: nextHash, runtimeHash: nextHash }));
  const hostDirectory = path.join(temp, 'foreign-host');
  await fs.mkdir(hostDirectory);
  await fs.writeFile(path.join(hostDirectory, 'com.nowly.slack_terminal.json'), JSON.stringify({ name: 'foreign' }));
  await assert.rejects(
    installRuntime({ ...options, artifact: second, registerHost: true, hostDirectory }),
    /Foreign native/,
  );
  assert.equal(await fs.readFile(path.join(profile, 'service-install.json'), 'utf8'), before);
  assert.equal(
    get(json(await fs.readFile(path.join(profile, 'runtime-active.json'))), 'artifactId'),
    get(first, 'activeVersion'),
  );
  const owner = serviceOwner(artifact);
  let loaded: string | null = null,
    foreign = false,
    running = false;
  const calls: (string | undefined)[] = [];
  const adapter = owner.createLaunchAgent({
    platform: 'darwin',
    uid: () => 123,
    exec: async (_file, args) => {
      calls.push(args[0]);
      if (args[0] === 'print') {
        if (!loaded) throw Object.assign(Error('missing'), { code: 113 });
        return {
          stdout: `path = ${foreign ? '/foreign.plist' : loaded}\nprogram = ${service.nodePath}\nSLACK_TERMINAL_INSTALLATION_ID => ${service.installationId}\n${running ? 'pid = 99' : ''}`,
        };
      }
      if (args[0] === 'bootstrap') loaded = args[2];
      if (args[0] === 'bootout') loaded = null;
      return { stdout: '' };
    },
  });
  await fs.rm(path.join(profile, 'service-stopped.json'));
  await fs.writeFile(
    path.join(profile, 'service-start.json'),
    JSON.stringify({ generation: 'old-generation', expiresAt: Date.now() + 10000, cancelled: false }),
  );
  await adapter.start({ profile, startupGeneration: 'old-generation' });
  foreign = true;
  await assert.rejects(installRuntime({ ...options, artifact: second, launchAgent: adapter }), {
    code: 'SERVICE_OWNERSHIP',
  });
  assert.equal(calls.at(-1), 'print');
  foreign = false;
  running = true;
  await assert.rejects(installRuntime({ ...options, artifact: second, launchAgent: adapter }), {
    code: 'PROFILE_LOCKED',
  });
  assert.equal(calls.at(-1), 'print');
  running = false;
  const migrated = await installRuntime({ ...options, artifact: second, launchAgent: adapter });
  assert.equal(migrated.status, 'active');
  assert.deepEqual(calls.slice(-2), ['print', 'bootout']);
  const migratedService = json(await fs.readFile(path.join(profile, 'service-install.json')));
  assert.notEqual(get(migratedService, 'nodePath'), service.nodePath);
  assert.equal(get(migratedService, 'installationId'), service.installationId);
  await fs.writeFile(path.join(profile, 'runtime-installing.json'), JSON.stringify({ backup: first.backup }));
  assert.throws(() => owner.serviceStartupGeneration({ profile }), { code: 'INSTALLATION_IN_PROGRESS' });
  await assert.rejects(run(launcher, ['status'], { env: { PATH: '', HOME: temp } }));
  await fs.rm(path.join(profile, 'runtime-installing.json'));
  const unavailable = await installRuntime({
    ...options,
    doctor: async () => ({ ok: false, authenticated: false, code: 'CODEX_UNAVAILABLE' }),
  });
  assert.equal(get(unavailable, 'ready'), false);
  assert.ok(get(unavailable, 'nextSteps', 'length'));
  const migratedBytes = await fs.readFile(path.join(profile, 'service-install.json'), 'utf8');
  await fs.writeFile(path.join(profile, 'workspace-folders.json'), 'broken');
  await assert.rejects(installRuntime(options), /workspace-folders/);
  assert.equal(await fs.readFile(path.join(profile, 'workspace-folders.json'), 'utf8'), 'broken');
  assert.equal(await fs.readFile(path.join(profile, 'service-install.json'), 'utf8'), migratedBytes);
});
