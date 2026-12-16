import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { z } from 'zod';
import { callable, importFile, shape } from './helpers/typed-loaders-a.cjs';
// dev-service.mts is ESM tooling run by Node type stripping; only the members used are checked.
const Module = z.object({ prepareDevServiceStart: callable, devServiceEnv: callable, serviceExitShutdownCode: callable });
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
  const env = z.record(z.string(), z.string()).parse(devServiceEnv({ NOSCRATCH_OFFLINE: '1', PATH: '/bin' }, '0.6.9', '/r/.dwarf/terminal/dev-build/main.cjs'));
  assert.deepEqual(env, { NOSCRATCH_OFFLINE: '1', PATH: '/bin', NOSCRATCH_DEV_BROWSER_BRIDGE: '1', NOSCRATCH_DEV_RUNTIME_VERSION: '0.6.9', NOSCRATCH_DEV_APP_MAIN: '/r/.dwarf/terminal/dev-build/main.cjs' });
});

test('only a service that stops after ready ends the loop from its exit; before ready the start fails', async () => {
  const { serviceExitShutdownCode } = await load();
  assert.equal(serviceExitShutdownCode({ ready: true, stopping: false, code: 0 }), 0);
  assert.equal(serviceExitShutdownCode({ ready: true, stopping: false, code: 1 }), 1);
  assert.equal(serviceExitShutdownCode({ ready: true, stopping: false, code: null }), 1);
  assert.equal(serviceExitShutdownCode({ ready: false, stopping: false, code: 0 }), null);
  assert.equal(serviceExitShutdownCode({ ready: true, stopping: true, code: 0 }), null);
});
