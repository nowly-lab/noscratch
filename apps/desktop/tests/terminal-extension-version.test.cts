import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { spawnSync } from 'node:child_process';
import { z } from 'zod';
import { shape } from './helpers/typed-loaders-a.cjs';

const Result = z.object({ version: z.unknown().optional(), archive: z.string() });
const Descriptor = z.object({ version: z.unknown().optional(), extensionId: z.unknown().optional(), assets: z.array(z.object({ name: z.unknown().optional() })).min(1) });

async function fixture(t: TestContext, manifestVersion = '0.6.1', extra: Record<string, unknown> = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'noscratch-version-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const script = path.join(root, 'apps/desktop/package-terminal-extension.py');
  await fs.mkdir(path.dirname(script), { recursive: true });
  await fs.copyFile(path.join(__dirname, '../package-terminal-extension.py'), script);
  await fs.writeFile(path.join(root, 'product-version.json'), JSON.stringify({ version: '0.6.1', buildNumber: 1 }));
  // Deliberately no Chrome-only version file: changing the single product owner must suffice.
  const source = path.join(root, '.dwarf/terminal/extension');
  const files = ['onboarding.html','onboarding.js','onboarding.css','reply-preparation.js','inline-panels.js','background.js','content.js','slack-context.js','chatwork-context.js','gmail-context.js','x-context.js','teams-context.js','popup.html','popup.css','popup.js','offscreen/offscreen.html','offscreen/index.js','tool-catalog.json','provider-artifacts.json','adapters/providers.js','icons/icon-16.png','icons/icon-32.png','icons/icon-48.png','icons/icon-128.png'];
  for (const name of files) {
    const file = path.join(source, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, 'fixture');
  }
  await fs.writeFile(path.join(source, 'manifest.json'), JSON.stringify({
    version: manifestVersion, ...extra, side_panel: { default_path: 'popup.html' },
    permissions: ['sidePanel'], action: {}, icons: {}, background: { service_worker: 'background.js' },
    content_scripts: [], web_accessible_resources: [],
  }));
  return { root, script };
}

test('Chrome ZIP derives its version from the same sole owner as the Mac app', async t => {
  const { root, script } = await fixture(t);
  const run = spawnSync('/usr/bin/python3', [script], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const result = shape(Result, JSON.parse(run.stdout));
  assert.equal(result.version, '0.6.1');
  const descriptor = shape(Descriptor, JSON.parse(await fs.readFile(path.join(root, '.dwarf/releases/chrome/0.6.1/release.json'), 'utf8')));
  assert.equal(descriptor.version, '0.6.1');
  assert.equal(descriptor.assets[0]?.name, 'Noscratch-Chrome-0.6.1.zip');
  // No fixed ID is true for a keyless unpacked ZIP.
  assert.equal(descriptor.extensionId, undefined);
  await fs.access(result.archive);
  const readme = spawnSync('/usr/bin/python3', ['-c', 'import sys,zipfile;print(zipfile.ZipFile(sys.argv[1]).read("README-ja.txt").decode())', result.archive], { encoding: 'utf8' });
  assert.equal(readme.status, 0, readme.stderr);
  assert.equal(readme.stdout.match(/Macアプリ（(\d+\.\d+\.\d+)）/)?.[1], descriptor.version);
  assert.match(readme.stdout, /~\/Noscratch\/Noscratch-Chrome/);
});

test('Chrome packaging also writes a Web Store ZIP with manifest.json at the root and no README', async t => {
  const { root, script } = await fixture(t);
  const run = spawnSync('/usr/bin/python3', [script], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const result = shape(z.object({ webstoreArchive: z.string() }), JSON.parse(run.stdout));
  assert.equal(await fs.realpath(result.webstoreArchive), path.join(await fs.realpath(root), '.dwarf/releases/webstore/0.6.1/Noscratch-WebStore-0.6.1.zip'));
  const listing = spawnSync('/usr/bin/python3', ['-c', 'import sys,zipfile,json;z=zipfile.ZipFile(sys.argv[1]);print(json.dumps({"names":z.namelist(),"manifest":json.loads(z.read("manifest.json"))}))', result.webstoreArchive], { encoding: 'utf8' });
  assert.equal(listing.status, 0, listing.stderr);
  const store = shape(z.object({ names: z.array(z.string()), manifest: z.record(z.string(), z.unknown()) }), JSON.parse(listing.stdout));
  assert.ok(store.names.includes('manifest.json'));
  assert.ok(store.names.includes('background.js'));
  assert.ok(store.names.includes('icons/icon-128.png'));
  assert.equal(store.names.some(name => name.startsWith('Noscratch-Chrome/')), false);
  assert.equal(store.names.includes('README-ja.txt'), false);
  assert.equal(store.manifest.version, '0.6.1');
  assert.equal('key' in store.manifest, false);
  // The manual ZIP descriptor still names only the manual ZIP.
  const descriptor = shape(Descriptor, JSON.parse(await fs.readFile(path.join(root, '.dwarf/releases/chrome/0.6.1/release.json'), 'utf8')));
  assert.deepEqual(descriptor.assets.map(asset => asset.name), ['Noscratch-Chrome-0.6.1.zip']);
});

test('Chrome packaging rejects a manifest that still carries key (Chrome Web Store rejects it)', async t => {
  const { root, script } = await fixture(t, '0.6.1', { key: 'fixture' });
  const run = spawnSync('/usr/bin/python3', [script], { encoding: 'utf8' });
  assert.notEqual(run.status, 0);
  await assert.rejects(fs.access(path.join(root, '.dwarf/releases/chrome/0.6.1/release.json')));
});

test('Chrome packaging rejects a stale built manifest instead of labelling it with the product version', async t => {
  const { root, script } = await fixture(t, '0.6.0');
  const run = spawnSync('/usr/bin/python3', [script], { encoding: 'utf8' });
  assert.notEqual(run.status, 0);
  await assert.rejects(fs.access(path.join(root, '.dwarf/releases/chrome/0.6.1/release.json')));
});
