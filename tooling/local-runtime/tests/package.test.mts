import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildRuntime, verifyArtifact } from '../build.mts';
import { get, json } from './helpers.mts';
test('mixedVersionsAndHeadlessInstall: independent Node + actual native PTY + independent browser bridge', {
  timeout: 120000,
}, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'slack-artifact-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const artifact = path.join(temp, 'artifact');
  const built = await buildRuntime({ out: artifact });
  const manifest = await verifyArtifact(artifact);
  assert.equal(manifest.runtimeHash, built.runtimeHash);
  // Actual management startup imports must resolve after relocation, without
  // the dev Electron build's node_modules symlink or checkout ancestors.
  execFileSync(path.join(artifact,'bin/node'),[fileURLToPath(new URL('./fixtures/require-module.mts',import.meta.url)),path.join(artifact,'desktop/terminal/native-updates.cjs')],{cwd:temp,env:{PATH:'',HOME:temp},encoding:'utf8'});

  assert.equal(manifest.arch, process.arch);
  const notices = json(await fs.readFile(path.join(artifact,'notices/inventory.json'),'utf8'));
  const packages = get(notices, 'packages');
  assert.equal(Array.isArray(packages) && packages.some(pkg=>String(get(pkg, 'name')).startsWith('@opentabs-dev/')), false);
  assert.equal(manifest.files.some(file=>file.path.includes('@opentabs-dev')),false);
  // Error reporting goes to PostHog through fetch; no Sentry SDK, notice or DSN is shipped.
  assert.equal(Array.isArray(packages) && packages.some(pkg=>/^@(sentry|apm-js-collab)\//.test(String(get(pkg, 'name')))), false);
  assert.equal(manifest.files.some(file=>/@sentry|sentry-javascript/.test(file.path)),false);
  const observability = json(await fs.readFile(path.join(artifact,'observability.json'),'utf8'));
  assert.equal(get(observability,'posthogToken'),process.env.NOSCRATCH_POSTHOG_TOKEN||get(json(await fs.readFile(new URL('../../../product-observability.json',import.meta.url),'utf8')),'posthogToken')||null);
  assert.equal(get(observability,'sentryDsn'),undefined);
  const result = JSON.parse(
    execFileSync(path.join(artifact, 'bin/node'), [path.join(artifact, 'smoke.cjs')], {
      env: { PATH: '', HOME: temp },
      cwd: temp,
      encoding: 'utf8',
    }).trim(),
  );
  assert.equal(result.pty, 'ready');
  assert.equal(result.browserBridge, 'ready');
  assert.equal(result.server, 'ready');
  assert.equal(result.nodeABI, manifest.nodeABI);
  const electronCopy = path.join(temp, 'Optional.app/Contents/Resources/shared-runtime');
  await fs.cp(artifact, electronCopy, { recursive: true, verbatimSymlinks: true });
  assert.equal((await verifyArtifact(electronCopy)).runtimeHash, manifest.runtimeHash);
  await fs.writeFile(path.join(artifact, 'cli/src/cli.cjs'), 'tampered');
  await assert.rejects(verifyArtifact(artifact), /integrity/);
});
