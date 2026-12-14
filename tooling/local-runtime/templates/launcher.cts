// Installed as <profile>/bin/launcher.cjs (emitted by tsc, copied verbatim by
// install.mjs). The profile is this file's parent directory; the active release
// is named by runtime-active.json, so no per-install values are embedded.
import * as fs from 'node:fs';
import * as path from 'node:path';
type Cli = { runCli(argv: string[]): Promise<number> };
function isCli(value: unknown): value is Cli {
  return typeof value === 'object' && value !== null && 'runCli' in value && typeof value.runCli === 'function';
}
function activeArtifactId(raw: string): string {
  const active: unknown = JSON.parse(raw);
  const artifactId: unknown = typeof active === 'object' && active !== null ? Reflect.get(active, 'artifactId') : undefined;
  if (typeof artifactId !== 'string') throw Error('INVALID_ACTIVE_RUNTIME');
  return artifactId;
}
const profile = path.resolve(__dirname, '..');
if (fs.existsSync(path.join(profile, 'runtime-installing.json'))) throw Error('INSTALLATION_IN_PROGRESS');
const root = path.join(profile, 'runtime/versions', activeArtifactId(fs.readFileSync(path.join(profile, 'runtime-active.json'), 'utf8')));
const argv = process.argv.slice(2);
if (!argv.includes('--profile')) argv.push('--profile', profile);
const cli: unknown = require(path.join(root, 'cli/src/cli.cjs'));
if (!isCli(cli)) throw Error('INVALID_RUNTIME_CLI');
cli.runCli(argv).then(code => (process.exitCode = code));
