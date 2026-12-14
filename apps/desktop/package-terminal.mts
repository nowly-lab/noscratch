import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import {writeUpdaterConfig} from './release/artifacts.mts';
import { errorCode, readProductBrand, readProductVersion } from './product-metadata.mts';
import { validateReleaseConfig } from './release/release-config.mts';
import { verifyArtifact, inventory, hash } from '../../tooling/local-runtime/build.mts';
const brand=await readProductBrand();
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
// In Node the electron package exports the path of its bundled executable.
function electronExecutable(): string {
  const executable: unknown = createRequire(import.meta.url)('electron');
  if (typeof executable !== 'string') throw Error('Electron executable path unavailable');
  return executable;
}
// Electron treats the vanilla executable name as a development runtime.
// Keep the executable and launch metadata consistent before any signing.
export async function configureMainExecutable(bundle: string): Promise<void> {
  await fs.rename(path.join(bundle, 'Contents/MacOS/Electron'), path.join(bundle, 'Contents/MacOS', brand.name));
  execFileSync('/usr/bin/python3', ['-c', "import plistlib,sys;p=sys.argv[1];d=plistlib.load(open(p,'rb'));d['LSUIElement']=False;plistlib.dump(d,open(p,'wb'))", path.join(bundle, 'Contents/Info.plist')]);
  execFileSync('/usr/bin/plutil', ['-replace', 'CFBundleExecutable', '-string', brand.name, path.join(bundle, 'Contents/Info.plist')]);
}
export interface PackageTerminalOptions {
  artifact?: string;
  bundle?: string;
  sign?: boolean;
  releaseConfig?: unknown;
}
export interface PackagedTerminal {
  bundle: string;
  bundleId: 'com.nowly.slack-terminal';
  runtimeHash: string;
  electronBundledRuntimeHash: string;
  bundleHash: string;
}
export async function packageTerminal({
  artifact = path.join(root, '.dwarf/local-runtime/artifact'),
  bundle = path.join(root, '.dwarf/terminal/'+brand.bundleName),
  sign = true,
  releaseConfig,
}: PackageTerminalOptions = {}): Promise<PackagedTerminal> {
  const runtime = await verifyArtifact(artifact);
  const product=await readProductVersion();
  if(runtime.version!==product.version)throw Error('Product/runtime version mismatch');
  if(releaseConfig&&validateReleaseConfig(releaseConfig).appVersion!==product.version)throw Error('Release version mismatch');
  try {
    await fs.access(bundle);
    throw Error('Package destination exists: ' + bundle);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
  execFileSync('/usr/bin/ditto', [path.resolve(electronExecutable(), '../../..'), bundle]);
  await configureMainExecutable(bundle);
  const app = path.join(bundle, 'Contents/Resources/app');
  await fs.mkdir(app, { recursive: true });
  await fs.copyFile(path.join(root, 'apps/desktop/assets/Noscratch.icns'), path.join(bundle, 'Contents/Resources/Noscratch.icns'));
  await fs.cp(path.join(artifact, 'desktop'), app, { recursive: true, verbatimSymlinks: true });
  const shared = path.join(bundle, 'Contents/Resources/shared-runtime');
  await fs.cp(artifact, shared, { recursive: true, verbatimSymlinks: true });
  await fs.symlink('../shared-runtime/node_modules', path.join(app, 'node_modules'));
  if(releaseConfig){
    await fs.writeFile(path.join(app,'release-config.json'),JSON.stringify(validateReleaseConfig(releaseConfig)));
    // --prepackaged skips electron-builder's app-update.yml generation.
    // Emit it before any app signing: updater downloads read it even with setFeedURL.
    await writeUpdaterConfig(path.dirname(app),releaseConfig);
  }
  await fs.writeFile(
    path.join(app, 'package.json'),
    JSON.stringify({ name: 'noscratch', version: runtime.version, main: 'entry.cjs' }),
  );
  // The checked entry (packaged-entry.cts) is emitted by tsc and shipped in the desktop build.
  await fs.rename(path.join(app, 'packaged-entry.cjs'), path.join(app, 'entry.cjs'));
  execFileSync('/usr/bin/python3', [
    '-c',
    `import pathlib,plistlib,sys
p=pathlib.Path(sys.argv[1]);identity='com.nowly.slack-terminal'
for f in p.rglob('Info.plist'):
 with f.open('rb') as h:d=plistlib.load(h)
 old=d.get('CFBundleIdentifier','')
 if old.startswith('com.github.Electron'):d['CFBundleIdentifier']=old.replace('com.github.Electron',identity,1)
 if f==p/'Contents/Info.plist':d.update(CFBundleIconFile='Noscratch.icns',CFBundleIdentifier=identity,CFBundleName=sys.argv[4],CFBundleDisplayName=sys.argv[4],CFBundleShortVersionString=sys.argv[2],CFBundleVersion=sys.argv[3],LSUIElement=False)
 with f.open('wb') as h:plistlib.dump(d,h)
`,
    bundle,
    runtime.version,
    String(product.buildNumber),
    brand.name,
  ]);
  // Sign the app; preserve exact runtime bytes (including its copied Node) by
  // excluding shared-runtime from deep re-signing. The Electron skeleton is signed.
  if(sign){
  for (const entry of await fs.readdir(path.join(bundle, 'Contents/Frameworks'))) {
    if (entry.endsWith('.app') || entry.endsWith('.framework'))
      execFileSync(
        '/usr/bin/codesign',
        ['--force', '--deep', '--sign', '-', path.join(bundle, 'Contents/Frameworks', entry)],
        { stdio: 'inherit' },
      );
  }
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', bundle], { stdio: 'inherit' });
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle]);
  }
  const embedded = await verifyArtifact(shared);
  if (embedded.runtimeHash !== runtime.runtimeHash) throw Error('Electron runtime parity mismatch');
  return {
    bundle,
    bundleId: 'com.nowly.slack-terminal',
    runtimeHash: runtime.runtimeHash,
    electronBundledRuntimeHash: embedded.runtimeHash,
    bundleHash: hash(JSON.stringify(await inventory(bundle))),
  };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  console.log(JSON.stringify(await packageTerminal()));
