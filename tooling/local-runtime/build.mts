import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
// This module ships inside the artifact as emitted build.mjs; its source lives
// in tooling/local-runtime/build.mts.
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
export type ArtifactFile =
  | { path: string; link: string; mode?: undefined; sha256?: undefined }
  | { path: string; link?: undefined; mode: number; sha256: string };
// verifyArtifact checks only the protocol, the hash and the file inventory; the
// descriptive fields are optional so sealed or re-signed manifests stay valid.
export type ArtifactManifest = {
  version?: string;
  protocolVersion: 2;
  platform?: string;
  arch?: string;
  nodeABI?: string;
  nodeVersion?: string;
  revision?: string;
  runtimeHash: string;
  artifactId?: string;
  files: ArtifactFile[];
};
export type NodeIdentity = { version: string; platform: string; arch: string; nodeABI: string };
type Notice = { name: string; version: string; license: unknown; repository: unknown; licenses: string[] };
// Untrusted JSON is read structurally; each field is validated where it is used.
export const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
function text(value: unknown, key: string, where: string): string {
  const result = field(value, key);
  if (typeof result !== 'string') throw Error(`Invalid ${where}: ${key}`);
  return result;
}
const keys = (value: unknown): string[] => (typeof value === 'object' && value !== null ? Object.keys(value) : []);
export async function readJson(file: string): Promise<unknown> {
  const value: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
  return value;
}
export const errorCode = (error: unknown): unknown => field(error, 'code');
export const hash = (bytes: string | Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
export async function inventory(directory: string, relative = ''): Promise<ArtifactFile[]> {
  const files: ArtifactFile[] = [];
  for (const item of (await fs.readdir(path.join(directory, relative), { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const name = path.join(relative, item.name),
      full = path.join(directory, name);
    if (name === 'artifact.json') continue;
    if (item.isDirectory()) files.push(...(await inventory(directory, name)));
    else if (item.isSymbolicLink()) {
      const target = await fs.readlink(full),
        resolved = await fs.realpath(full);
      if (!resolved.startsWith((await fs.realpath(directory)) + path.sep))
        throw Error('External artifact symlink: ' + name);
      files.push({ path: name, link: target });
    } else files.push({ path: name, mode: (await fs.stat(full)).mode & 0o777, sha256: hash(await fs.readFile(full)) });
  }
  return files;
}
function isArtifactFile(value: unknown): value is ArtifactFile {
  if (typeof field(value, 'path') !== 'string') return false;
  const link = field(value, 'link');
  return typeof link === 'string' || (typeof field(value, 'mode') === 'number' && typeof field(value, 'sha256') === 'string');
}
function isManifest(value: unknown): value is ArtifactManifest {
  const files = field(value, 'files');
  return (
    field(value, 'protocolVersion') === 2 &&
    typeof field(value, 'runtimeHash') === 'string' &&
    ['version', 'platform', 'arch', 'nodeABI', 'nodeVersion', 'revision', 'artifactId'].every(key => {
      const item = field(value, key);
      return item === undefined || typeof item === 'string';
    }) &&
    Array.isArray(files) &&
    files.every(isArtifactFile)
  );
}
export async function verifyArtifact(artifact: string): Promise<ArtifactManifest> {
  const manifest = await readJson(path.join(artifact, 'artifact.json'));
  const files = await inventory(artifact);
  if (
    !isManifest(manifest) ||
    hash(JSON.stringify(files)) !== manifest.runtimeHash ||
    JSON.stringify(files) !== JSON.stringify(manifest.files)
  )
    throw Error('Artifact integrity mismatch');
  return manifest;
}
// Owned workspace packages ship emitted JavaScript only, never their TypeScript
// sources or compiler configuration.
const isTypeScriptSource = (name: string): boolean =>
  name.endsWith('.cts') || name.endsWith('.mts') || /^tsconfig.*\.json$/.test(name);
const minimumNode = [24, 20, 0];
function supportedNode(version: string): boolean {
  const parts = version.slice(1).split('.').map(Number);
  for (const [index, minimum] of minimumNode.entries()) {
    const part = parts[index] ?? 0;
    if (part !== minimum) return part > minimum;
  }
  return true;
}
function nodeIdentity(raw: string): NodeIdentity {
  const value: unknown = JSON.parse(raw);
  return {
    version: text(value, 'version', 'bundled Node identity'),
    platform: text(value, 'platform', 'bundled Node identity'),
    arch: text(value, 'arch', 'bundled Node identity'),
    nodeABI: text(value, 'nodeABI', 'bundled Node identity'),
  };
}
export async function buildRuntime({
  out = path.join(root, '.dwarf/local-runtime/artifact'),
  nodePath = process.env.SLACK_TERMINAL_BUNDLE_NODE || process.execPath,
  nodeLicense = process.env.SLACK_TERMINAL_NODE_LICENSE || path.resolve(nodePath, '../../LICENSE'),
}: { out?: string; nodePath?: string; nodeLicense?: string } = {}): Promise<ArtifactManifest> {
  const node = nodeIdentity(
    execFileSync(
      nodePath,
      [
        '-p',
        'JSON.stringify({version:process.version,platform:process.platform,arch:process.arch,nodeABI:process.versions.modules})',
      ],
      { encoding: 'utf8' },
    ),
  );
  if (
    !supportedNode(node.version) ||
    node.arch !== process.arch ||
    node.platform !== process.platform
  )
    throw Error('Build requires executable host Node >=24.20.0; cross-architecture artifacts are not verified');
  await fs.access(nodeLicense);
  if (node.platform === 'darwin') {
    const dependencies = execFileSync('/usr/bin/otool', ['-L', nodePath], { encoding: 'utf8' })
      .split('\n')
      .slice(1)
      .map(line => line.trim().split(' ')[0])
      .filter(Boolean);
    if (dependencies.some(file => !file.startsWith('/usr/lib/') && !file.startsWith('/System/Library/')))
      throw Error('Bundled Node has non-system dynamic libraries');
  }
  await fs.mkdir(path.dirname(out), { recursive: true });
  const stage = await fs.mkdtemp(out + '.stage-');
  const sources = await readJson(path.join(here, 'notices/sources.json'));
  const supplemental = (Array.isArray(sources) ? sources : []).map(row => ({
    package: text(row, 'package', 'notices/sources.json'),
    file: text(row, 'file', 'notices/sources.json'),
  }));
  const packages = new Map<string, string>(),
    notices: Notice[] = [];
  async function copyPackage(sourcePath: string): Promise<string> {
    const source = await fs.realpath(sourcePath);
    const known = packages.get(source);
    if (known) return known;
    const pkg = await readJson(path.join(source, 'package.json'));
    const name = text(pkg, 'name', source + '/package.json'),
      version = text(pkg, 'version', source + '/package.json');
    const destination = path.join(
      stage,
      'node_modules/.store',
      `${name.replaceAll('/', '+')}@${version}-${hash(path.relative(root, source)).slice(0, 8)}`,
    );
    packages.set(source, destination);
    // Third-party packages are copied unchanged; owned workspace packages are
    // compiled in place and contribute only their emitted JavaScript.
    const owned = !source.split(path.sep).includes('node_modules');
    await fs.cp(source, destination, {
      recursive: true,
      dereference: true,
      filter: p =>
        !['node_modules', '.git', 'tests'].includes(path.basename(p)) && !(owned && isTypeScriptSource(path.basename(p))),
    });
    if (name === 'node-pty' && node.platform === 'darwin')
      await fs.chmod(path.join(destination, 'prebuilds', 'darwin-' + node.arch, 'spawn-helper'), 0o755);
    const licenses = (await fs.readdir(source)).filter(n => /^(LICENSE|LICENCE|COPYING|NOTICE|THIRD_PARTY)/i.test(n));
    const fallback = supplemental.find(row => row.package === name);
    const licensePaths = licenses.map(n => path.relative(stage, path.join(destination, n)));
    if (!licensePaths.length) {
      if (name.startsWith('@xterm/')) licensePaths.push('notices/XTERM-LICENSE');
      else if (name === '@slack-terminal/providers') licensePaths.push('notices/PROVIDERS-LICENSE');
      else if (name === '@slack-terminal/runtime') licensePaths.push('notices/ORCA-LICENSE');
      else if (fallback) licensePaths.push('notices/supplemental/' + fallback.file);
      else throw Error('Missing source license notice: ' + name);
    }
    notices.push({
      name,
      version,
      license: field(pkg, 'license') || 'See source notices',
      repository: field(pkg, 'repository') || null,
      licenses: licensePaths,
    });
    const req = createRequire(path.join(source, 'package.json'));
    for (const dependency of [...new Set([...keys(field(pkg, 'peerDependencies')), ...keys(field(pkg, 'dependencies'))])]) {
      let resolved: string | undefined;
      for (const directory of req.resolve.paths(dependency) || []) {
        const candidate = path.join(directory, dependency, 'package.json');
        try {
          await fs.access(candidate);
          resolved = candidate;
          break;
        } catch {}
      }
      if (!resolved) {
        if (field(field(field(pkg, 'peerDependenciesMeta'), dependency), 'optional')) continue;
        throw Error('Cannot resolve ' + dependency);
      }
      const child = await copyPackage(path.dirname(resolved));
      const link = path.join(destination, 'node_modules', dependency);
      await fs.mkdir(path.dirname(link), { recursive: true });
      await fs.symlink(path.relative(path.dirname(link), child), link);
    }
    return destination;
  }
  try {
    // Packaged JavaScript is emitted in place by tsc; refuse a stale or clean checkout.
    for (const emitted of [
      'packages/slack-terminal-runtime/src/runtime.cjs',
      'apps/local-server/src/cli.cjs',
      path.relative(root, path.join(here, 'install.mjs')),
      path.relative(root, path.join(here, 'templates/launcher.cjs')),
    ])
      await fs.access(path.join(root, emitted)).catch(() => {
        throw Error('Compile TypeScript before building the runtime artifact; missing ' + emitted);
      });
    await fs.mkdir(path.join(stage, 'bin'));
    await fs.copyFile(nodePath, path.join(stage, 'bin/node'));
    await fs.chmod(path.join(stage, 'bin/node'), 0o755);
    await fs.mkdir(path.join(stage, 'notices'));
    await fs.copyFile(nodeLicense, path.join(stage, 'notices/NODE-LICENSE'));
    await fs.copyFile(
      path.join(root, 'apps/desktop/node_modules/@xterm/xterm/LICENSE'),
      path.join(stage, 'notices/XTERM-LICENSE'),
    );
    await fs.copyFile(
      path.join(root, 'apps/desktop/terminal/ORCA-LICENSE.txt'),
      path.join(stage, 'notices/ORCA-LICENSE'),
    );
    await fs.cp(path.join(here, 'notices'), path.join(stage, 'notices/supplemental'), { recursive: true });
    await fs.copyFile(path.join(root, 'packages/slack-terminal-providers/THIRD_PARTY_LICENSES.txt'), path.join(stage, 'notices/PROVIDERS-LICENSE'));
    for (const [name, source] of [
      ['@slack-terminal/runtime', 'packages/slack-terminal-runtime'],
      ['electron-updater', 'apps/desktop/node_modules/electron-updater'],
      ['zod', 'apps/desktop/node_modules/zod'],
    ] as const) {
      const dest = await copyPackage(path.join(root, source)),
        link = path.join(stage, 'node_modules', name);
      await fs.mkdir(path.dirname(link), { recursive: true });
      await fs.symlink(path.relative(path.dirname(link), dest), link);
    }
    const observability = await readJson(path.join(root, 'product-observability.json'));
    await fs.writeFile(path.join(stage,'observability.json'),JSON.stringify({version:1,posthogToken:process.env.NOSCRATCH_POSTHOG_TOKEN||field(observability,'posthogToken')||null,appVersion:field(await readJson(path.join(root,'product-version.json')),'version')}));
    await fs.cp(path.join(root, 'apps/local-server'), path.join(stage, 'cli'), {
      recursive: true,
      filter: p => !['node_modules', 'tests'].includes(path.basename(p)) && !isTypeScriptSource(path.basename(p)),
    });
    await fs.cp(path.join(root, '.dwarf/terminal/extension'), path.join(stage, 'extension'), { recursive: true });
    await fs.cp(path.join(root, '.dwarf/terminal/build'), path.join(stage, 'desktop'), {
      recursive: true,
      filter: p => path.basename(p) !== 'node_modules',
    });
    await fs.mkdir(path.join(stage, 'cli/static'), { recursive: true });
    for (const name of ['index.html', 'renderer.js', 'style.css'])
      await fs.copyFile(path.join(stage, 'desktop', name), path.join(stage, 'cli/static', name));
    const provider = await fs.realpath(
      path.join(stage, 'node_modules/@slack-terminal/runtime/node_modules/@slack-terminal/providers'),
    );
    const extensionManifest = await readJson(path.join(stage, 'extension/manifest.json'));
    // The Chrome Web Store rejects manifest.key; unpacked IDs are path-derived (see runtime extension-origins).
    if (
      field(extensionManifest, 'key') !== undefined ||
      field(extensionManifest, 'manifest_version') !== 3 ||
      field(field(extensionManifest, 'background'), 'service_worker') !== 'background.js'
    )
      throw Error('Extension identity/build mismatch');
    const receipt = await readJson(path.join(stage, 'extension/provider-artifacts.json'));
    const source = await fs.readFile(path.join(provider,'dist/adapter.js'));
    if(field(receipt, 'protocolVersion') !== 2 || hash(source)!==field(receipt, 'sha256') || !source.equals(await fs.readFile(path.join(stage,'extension/adapters/providers.js'))))
      throw Error('Mixed extension/provider artifacts');
    if(!(await fs.readFile(path.join(provider,'dist/catalog.json'))).equals(await fs.readFile(path.join(stage,'extension/tool-catalog.json')))) throw Error('Mixed extension/provider catalog');
    if(notices.some(pkg => pkg.name.startsWith('@opentabs-dev/'))) throw Error('Product depends on OpenTabs');
    // Emitted JavaScript (build.mts -> build.mjs, smoke.cts -> smoke.cjs, ...) keeps the artifact's file names.
    for (const name of ['build.mjs', 'install.mjs', 'recovery.mjs', 'bootstrap.mjs', 'smoke.cjs', 'service-template.plist'])
      await fs.copyFile(path.join(here, name), path.join(stage, name));
    await fs.mkdir(path.join(stage, 'templates'));
    for (const name of ['launcher.cjs', 'native-host.cjs'])
      await fs.copyFile(path.join(here, 'templates', name), path.join(stage, 'templates', name));
    const revision = execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    await fs.writeFile(
      path.join(stage, 'notices/inventory.json'),
      JSON.stringify(
        {
          revision,
          node: { ...node, sha256: hash(await fs.readFile(nodePath)), license: 'NODE-LICENSE' },
          providerProvenance: { revision: '71f15f54ac664891726062d8632791548b3dcb8f', license: 'PROVIDERS-LICENSE' },
          packages: notices,
        },
        null,
        2,
      ),
    );
    const files = await inventory(stage),
      runtimeHash = hash(JSON.stringify(files));
    const manifest: ArtifactManifest = {
      version: text(await readJson(path.join(root,'product-version.json')), 'version', 'product-version.json'),
      protocolVersion: 2,
      platform: node.platform,
      arch: node.arch,
      nodeABI: node.nodeABI,
      nodeVersion: node.version,
      revision,
      runtimeHash,
      artifactId: runtimeHash,
      files,
    };
    await fs.writeFile(path.join(stage, 'artifact.json'), JSON.stringify(manifest, null, 2));
    await fs.rm(out, { recursive: true, force: true });
    await fs.rename(stage, out);
    return manifest;
  } catch (error) {
    await fs.rm(stage, { recursive: true, force: true });
    throw error;
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const manifest = await buildRuntime();
  const artifact = path.join(root, '.dwarf/local-runtime/artifact');
  const evidence: unknown = JSON.parse(
    execFileSync(path.join(artifact, 'bin/node'), [path.join(artifact, 'smoke.cjs')], {
      env: { PATH: '', HOME: process.env.HOME },
      cwd: artifact,
      encoding: 'utf8',
    }).trim(),
  );
  execFileSync('/usr/bin/tar', ['-czf', artifact + '.tar.gz', '-C', path.dirname(artifact), path.basename(artifact)]);
  console.log(JSON.stringify({ artifact, tar: artifact + '.tar.gz', runtimeHash: manifest.runtimeHash, evidence }));
}
