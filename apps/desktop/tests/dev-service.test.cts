import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { z } from 'zod';
import { callable, importFile, shape } from './helpers/typed-loaders-a.cjs';
// dev-service.mts is ESM tooling run by Node type stripping; only the members used are checked.
const Module = z.object({ prepareDevServiceStart: callable, devServiceEnv: callable, serviceExitShutdownCode: callable, serviceSourceHash: callable, readDevServiceRecord: callable, writeDevServiceRecord: callable, reusableService: callable, keepServiceOnExit: callable, devToolMode: callable });
const load = async () => shape(Module, await importFile(path.resolve(__dirname, '../dev-service.mts')));

test('the loop start clears a stop marker and a cancelled start record left by the native host', async (t) => {
  const { prepareDevServiceStart } = await load();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'noscratch-dev-service-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  fs.writeFileSync(path.join(profile, 'service-stopped.json'), '{}');
  fs.writeFileSync(path.join(profile, 'service-start.json'), JSON.stringify({ generation: 'g', expiresAt: 1, cancelled: true }));
  fs.writeFileSync(path.join(profile, 'service-install.json'), '{}');
  prepareDevServiceStart(profile);
  assert.deepEqual(fs.readdirSync(profile), ['service-install.json']);
  // A second start finds nothing to clear and must not throw.
  prepareDevServiceStart(profile);
});

test('the service child gets the checkout bridge, the checkout product version and the loop Electron main', async () => {
  const { devServiceEnv } = await load();
  const env = z.record(z.string(), z.string()).parse(devServiceEnv({ NOSCRATCH_OFFLINE: '1', PATH: '/bin', NOSCRATCH_NO_MCP: '1' }, '0.6.9', '/r/.dwarf/terminal/dev-build/main.cjs', 'mcp'));
  assert.deepEqual(env, { NOSCRATCH_OFFLINE: '1', PATH: '/bin', NOSCRATCH_DEV_BROWSER_BRIDGE: '1', NOSCRATCH_DEV_RUNTIME_VERSION: '0.6.9', NOSCRATCH_DEV_APP_MAIN: '/r/.dwarf/terminal/dev-build/main.cjs' });
  // --no-mcp: the service starts its reply and knowledge LLMs without MCP (tool-mode.cts).
  const files = z.record(z.string(), z.string()).parse(devServiceEnv({ PATH: '/bin' }, '0.6.9', '/m.cjs', 'files'));
  assert.equal(files.NOSCRATCH_NO_MCP, '1');
});

test('only a service that stops after ready ends the loop from its exit; before ready the start fails', async () => {
  const { serviceExitShutdownCode } = await load();
  assert.equal(serviceExitShutdownCode({ ready: true, stopping: false, code: 0 }), 0);
  assert.equal(serviceExitShutdownCode({ ready: true, stopping: false, code: 1 }), 1);
  assert.equal(serviceExitShutdownCode({ ready: true, stopping: false, code: null }), 1);
  assert.equal(serviceExitShutdownCode({ ready: false, stopping: false, code: 0 }), null);
  assert.equal(serviceExitShutdownCode({ ready: true, stopping: true, code: 0 }), null);
});

const tempDir = (t: { after: (fn: () => void) => void }, prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('the service source hash follows the TypeScript sources the service runs, not their emitted output', async (t) => {
  const { serviceSourceHash } = await load();
  const root = tempDir(t, 'noscratch-dev-hash-');
  const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); };
  write('apps/local-server/src/main.cts', 'a');
  write('packages/slack-terminal-runtime/src/server.cts', 'b');
  write('packages/slack-terminal-runtime/src/server.cjs', 'emitted');
  const hash = z.string().parse(serviceSourceHash(root));
  assert.match(hash, /^[a-f0-9]{64}$/);
  assert.equal(serviceSourceHash(root), hash);
  write('packages/slack-terminal-runtime/src/server.cjs', 'emitted again');
  assert.equal(serviceSourceHash(root), hash);
  write('packages/slack-terminal-runtime/src/server.cts', 'c');
  const changed = serviceSourceHash(root);
  assert.notEqual(changed, hash);
  write('apps/local-server/src/extra.mts', 'd');
  const added = serviceSourceHash(root);
  assert.notEqual(added, changed);
  // Inputs beside the sources: the product version (the runtime version the extension checks), the
  // providers manifest the service imports, and the installed dependencies.
  let previous = added;
  for (const file of ['product-version.json', 'packages/slack-terminal-providers/manifest.json', 'pnpm-lock.yaml', 'package.json', 'apps/local-server/package.json', 'packages/slack-terminal-runtime/package.json']) {
    write(file, `v1 ${file}`);
    const next = serviceSourceHash(root);
    assert.notEqual(next, previous, file);
    write(file, `v2 ${file}`);
    assert.notEqual(serviceSourceHash(root), next, file);
    previous = serviceSourceHash(root);
  }
});

test('the dev service record round-trips privately and a damaged one reads as none', async (t) => {
  const { readDevServiceRecord, writeDevServiceRecord } = await load();
  const profile = tempDir(t, 'noscratch-dev-record-');
  assert.equal(readDevServiceRecord(profile), null);
  writeDevServiceRecord(profile, { pid: 42, sourceHash: 'a'.repeat(64), toolMode: 'files' });
  assert.deepEqual(readDevServiceRecord(profile), { pid: 42, sourceHash: 'a'.repeat(64), toolMode: 'files' });
  // A record an older loop wrote has no mode: it reads as none, so that service is restarted.
  fs.writeFileSync(path.join(profile, 'dev-service.json'), JSON.stringify({ pid: 42, sourceHash: 'a'.repeat(64) }));
  assert.equal(readDevServiceRecord(profile), null);
  assert.equal(fs.statSync(path.join(profile, 'dev-service.json')).mode & 0o777, 0o600);
  fs.writeFileSync(path.join(profile, 'dev-service.json'), '{broken');
  assert.equal(readDevServiceRecord(profile), null);
});

test('a running service is reused only when this loop started it from the same sources', async () => {
  const { reusableService } = await load();
  const record = { pid: 7, sourceHash: 'h', toolMode: 'mcp' };
  const same = { running: true, record, descriptorPid: 7, sourceHash: 'h', toolMode: 'mcp' };
  assert.equal(reusableService(same), true);
  assert.equal(reusableService({ ...same, running: false }), false);
  assert.equal(reusableService({ ...same, record: null }), false);
  assert.equal(reusableService({ ...same, descriptorPid: 8 }), false);
  assert.equal(reusableService({ ...same, descriptorPid: null }), false);
  assert.equal(reusableService({ ...same, sourceHash: 'other' }), false);
  // npx ... -- --no-mcp after a loop without it (or the other way): the service is started again.
  assert.equal(reusableService({ ...same, toolMode: 'files' }), false);
});

test('the loop leaves the service running only while it holds replies, never in the offline check', async () => {
  const { keepServiceOnExit } = await load();
  assert.equal(keepServiceOnExit({ checkOffline: false, sessions: 1 }), true);
  assert.equal(keepServiceOnExit({ checkOffline: false, sessions: 0 }), false);
  assert.equal(keepServiceOnExit({ checkOffline: true, sessions: 3 }), false);
});

test('pnpm dev -- --no-mcp picks the files tool mode, anything else keeps MCP', async () => {
  const { devToolMode } = await load();
  assert.equal(devToolMode(['node', 'dev-terminal.mts', '--no-mcp']), 'files');
  assert.equal(devToolMode(['node', 'dev-terminal.mts']), 'mcp');
  assert.equal(devToolMode(['node', 'dev-terminal.mts', '--no-electron']), 'mcp');
});
