import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';

test('release refuses unrelated repositories before touching providers', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'noscratch-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'scripts'));
  copyFileSync(new URL('../scripts/release.mts', import.meta.url), path.join(root, 'scripts/release.mts'));
  const git = (args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git(['init', '-q']);
  git(['remote', 'add', 'origin', 'https://github.com/nowly-lab/dwarf.git']);
  const result = spawnSync(process.execPath, ['scripts/release.mts', 'web', '--check'], { cwd: root, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /NOSCRATCH_ORIGIN_REQUIRED/);
  assert.doesNotMatch(result.stderr, /CLOUDFLARE/);
});

test('release preflight reports missing credentials without deploying', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'noscratch-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'scripts'));
  copyFileSync(new URL('../scripts/release.mts', import.meta.url), path.join(root, 'scripts/release.mts'));
  const git = (args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git(['init', '-q']);
  git(['remote', 'add', 'origin', 'https://github.com/nowly-lab/noscratch.git']);
  writeFileSync(path.join(root, 'product-version.json'), '{"version":"0.5.17"}');
  git(['add', '.']);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-qm', 'fixture']);
  git(['update-ref', 'refs/remotes/origin/main', git(['rev-parse', 'HEAD']).toString().trim()]);
  const result = spawnSync(process.execPath, ['scripts/release.mts', 'web', '--check'], {
    cwd: root, encoding: 'utf8', env: { ...process.env, CLOUDFLARE_API_TOKEN: '' },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /CLOUDFLARE_API_TOKEN_REQUIRED/);
  const ready = spawnSync(process.execPath, ['scripts/release.mts', 'web', '--check'], {
    cwd: root, encoding: 'utf8', env: { ...process.env, CLOUDFLARE_API_TOKEN: 'fixture-not-used' },
  });
  assert.equal(ready.status, 0, ready.stderr);
  assert.equal(JSON.parse(ready.stdout).published, false);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '--allow-empty', '-qm', 'not merged']);
  const outgoing = spawnSync(process.execPath, ['scripts/release.mts', 'web', '--check'], { cwd: root, encoding: 'utf8' });
  assert.notEqual(outgoing.status, 0);
  assert.match(outgoing.stderr, /MERGED_MAIN_HEAD_REQUIRED/);
  writeFileSync(path.join(root, 'dirty'), 'unrelated');
  const dirty = spawnSync(process.execPath, ['scripts/release.mts', 'web', '--check'], { cwd: root, encoding: 'utf8' });
  assert.notEqual(dirty.status, 0);
  assert.match(dirty.stderr, /CLEAN_WORKTREE_REQUIRED/);
});


test('Mac release prepares PTY before tests and stops on preparation failure', { skip: process.platform !== 'darwin' || process.arch !== 'arm64' }, t => {
  const root = mkdtempSync(path.join(tmpdir(), 'noscratch-mac-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['scripts', 'bin', 'apps/desktop']) mkdirSync(path.join(root, dir), { recursive: true });
  copyFileSync(new URL('../scripts/release.mts', import.meta.url), path.join(root, 'scripts/release.mts'));
  writeFileSync(path.join(root, 'product-version.json'), '{"version":"0.5.17"}');
  writeFileSync(path.join(root, 'apps/desktop/release-terminal.mts'), 'export async function buildRelease() { return { output: "fixture-output" }; }');
  const executable = (name: string, body: string) => {
    const file = path.join(root, 'bin', name);
    writeFileSync(file, '#!' + process.execPath + '\n' + body);
    chmodSync(file, 0o755);
  };
  executable('git', `const args = process.argv.slice(2);
if (args[0] === 'remote') console.log('https://github.com/nowly-lab/noscratch.git');
if (args[0] === 'rev-parse') console.log('fixture-main');`);
  executable('pnpm', `const fs = require('node:fs');
const command = process.argv.slice(2).join(' ');
fs.appendFileSync(process.env.COMMAND_LOG, command + '\\n');
if (command.endsWith('terminal:prepare') && process.env.FAIL_PREPARE === '1') process.exit(17);`);
  const log = path.join(root, 'commands.log');
  const env = { ...process.env, PATH: path.join(root, 'bin') + path.delimiter + process.env.PATH,
    COMMAND_LOG: log, CLOUDFLARE_API_TOKEN: 'fixture', CLOUDFLARE_R2_PARENT_ACCESS_KEY_ID: 'fixture',
    SLACK_TERMINAL_SIGN_IDENTITY: 'fixture', SLACK_TERMINAL_NOTARY_PROFILE: 'fixture',
    SLACK_TERMINAL_UPDATE_FEED_URL: 'https://noscratch.nowly.co.jp/releases/stable' };
  const failed = spawnSync(process.execPath, ['scripts/release.mts', 'mac'], { cwd: root, encoding: 'utf8', env: { ...env, FAIL_PREPARE: '1' } });
  assert.notEqual(failed.status, 0);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), [
    '--dir apps/desktop terminal:release:check', '--dir apps/desktop terminal:prepare',
  ]);
  writeFileSync(log, '');
  const passed = spawnSync(process.execPath, ['scripts/release.mts', 'mac'], { cwd: root, encoding: 'utf8', env });
  assert.equal(passed.status, 0, passed.stderr);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), [
    '--dir apps/desktop terminal:release:check', '--dir apps/desktop terminal:prepare', '--dir apps/desktop test',
    '--dir apps/desktop terminal:build', '--dir apps/desktop terminal:extension', '--dir tooling/local-runtime build',
    '--dir apps/landing exec node scripts/publish-release.mts fixture-output',
  ]);
});


test('web release invokes the landing deploy script instead of pnpm deploy', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'noscratch-web-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['scripts', 'bin']) mkdirSync(path.join(root, dir));
  copyFileSync(new URL('../scripts/release.mts', import.meta.url), path.join(root, 'scripts/release.mts'));
  writeFileSync(path.join(root, 'product-version.json'), '{"version":"0.5.17"}');
  for (const [name, body] of Object.entries({
    git: `if (process.argv[2] === 'remote') console.log('https://github.com/nowly-lab/noscratch.git');
if (process.argv[2] === 'rev-parse') console.log('fixture-main');`,
    pnpm: `const fs = require('node:fs'); const args = process.argv.slice(2);
fs.appendFileSync(process.env.COMMAND_LOG, args.join(' ') + '\\n');
if (args.at(-1) === 'deploy' && args.at(-2) !== 'run') { console.error('ERR_PNPM_INVALID_DEPLOY_TARGET'); process.exit(17); }`,
  })) {
    const file = path.join(root, 'bin', name);
    writeFileSync(file, '#!' + process.execPath + '\n' + body);
    chmodSync(file, 0o755);
  }
  const log = path.join(root, 'commands.log');
  const result = spawnSync(process.execPath, ['scripts/release.mts', 'web'], { cwd: root, encoding: 'utf8',
    env: { ...process.env, PATH: path.join(root, 'bin') + path.delimiter + process.env.PATH,
      COMMAND_LOG: log, CLOUDFLARE_API_TOKEN: 'fixture' } });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), [
    '--filter @slack-terminal/landing test', '--filter @slack-terminal/landing typecheck',
    '--filter @slack-terminal/landing build', '--filter @slack-terminal/landing run deploy',
  ]);
});

function storeFixture(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(path.join(tmpdir(), 'noscratch-store-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['scripts', 'bin']) mkdirSync(path.join(root, dir));
  copyFileSync(new URL('../scripts/release.mts', import.meta.url), path.join(root, 'scripts/release.mts'));
  writeFileSync(path.join(root, 'product-version.json'), '{"version":"0.6.6"}');
  // Stand-in for the store module: records what release.mts hands it, never touches the network.
  writeFileSync(path.join(root, 'scripts/chrome-web-store.mts'), `import { appendFileSync } from 'node:fs';
export async function submitToChromeWebStore(input) {
  appendFileSync(process.env.COMMAND_LOG, 'submit ' + input.version + ' ' + Buffer.from(input.zip).toString() + ' ' + JSON.parse(input.serviceAccountJson).client_email + '\\n');
  return { action: 'submitted', version: input.version, state: 'PENDING_REVIEW', warnings: [] };
}
export async function readStoreStatus(json) {
  appendFileSync(process.env.COMMAND_LOG, 'status ' + JSON.parse(json).client_email + '\\n');
  return { publishedItemRevisionStatus: { state: 'PUBLISHED', distributionChannels: [{ crxVersion: '0.5.23' }] } };
}
`);
  // Stand-in for the Homebrew module: records the version, never dispatches or downloads.
  writeFileSync(path.join(root, 'scripts/homebrew-cask.mts'), `import { appendFileSync } from 'node:fs';
export async function releaseHomebrewCask(version) {
  appendFileSync(process.env.COMMAND_LOG, 'cask ' + version + '\\n');
  return { version, sha256: 'f'.repeat(64) };
}
`);
  for (const [name, body] of Object.entries({
    git: `const args = process.argv.slice(2);
if (args[0] === 'remote') console.log('https://github.com/nowly-lab/noscratch.git');
if (args[0] === 'rev-parse') console.log('fixture-main');
if (args[0] === 'status' && process.env.DIRTY === '1') console.log(' M dirty');`,
    pnpm: `require('node:fs').appendFileSync(process.env.COMMAND_LOG, process.argv.slice(2).join(' ') + '\\n');`,
    python3: `const fs = require('node:fs'), path = require('node:path');
fs.appendFileSync(process.env.COMMAND_LOG, 'python3 ' + process.argv.slice(2).join(' ') + '\\n');
const out = path.join(process.cwd(), '.dwarf/releases/webstore/0.6.6');
fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, 'Noscratch-WebStore-0.6.6.zip'), 'store-zip');`,
  })) {
    const file = path.join(root, 'bin', name);
    writeFileSync(file, '#!' + process.execPath + '\n' + body);
    chmodSync(file, 0o755);
  }
  const log = path.join(root, 'commands.log');
  writeFileSync(log, '');
  const env = { ...process.env, PATH: path.join(root, 'bin') + path.delimiter + process.env.PATH, COMMAND_LOG: log,
    CLOUDFLARE_API_TOKEN: '', CLOUDFLARE_R2_PARENT_ACCESS_KEY_ID: '',
    CHROME_WEB_STORE_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'fixture@example.iam.gserviceaccount.com' }) };
  const run = (args: string[], extra: Record<string, string> = {}) =>
    spawnSync(process.execPath, ['scripts/release.mts', ...args], { cwd: root, encoding: 'utf8', env: { ...env, ...extra } });
  return { log, run };
}

test('store preflight needs only the Chrome Web Store service account', t => {
  const { run } = storeFixture(t);
  const missing = run(['store', '--check'], { CHROME_WEB_STORE_SERVICE_ACCOUNT_JSON: '' });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /CHROME_WEB_STORE_SERVICE_ACCOUNT_JSON_REQUIRED/);
  assert.doesNotMatch(missing.stderr, /CLOUDFLARE/);
  const ready = run(['store', '--check']);
  assert.equal(ready.status, 0, ready.stderr);
  assert.deepEqual(JSON.parse(ready.stdout), { surface: 'store', version: '0.6.6', preflight: 'local-inputs-only', published: false });
  const unknown = run(['store', '--force']);
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /Use pnpm release <web\|mac\|brew\|chrome\|store>/);
});

test('store release builds the extension, packages it and submits the Web Store ZIP', t => {
  const { log, run } = storeFixture(t);
  const result = run(['store']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), [
    '--dir apps/desktop terminal:extension',
    'python3 apps/desktop/package-terminal-extension.py',
    'submit 0.6.6 store-zip fixture@example.iam.gserviceaccount.com',
  ]);
  assert.deepEqual(JSON.parse(result.stdout.trim().split('\n').at(-1) ?? ''), { surface: 'store', action: 'submitted', version: '0.6.6', state: 'PENDING_REVIEW', warnings: [] });
});

test('store status is read-only and works outside a clean main checkout', t => {
  const { log, run } = storeFixture(t);
  const result = run(['store', '--status'], { DIRTY: '1' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['status fixture@example.iam.gserviceaccount.com']);
  assert.equal(JSON.parse(result.stdout).publishedItemRevisionStatus.distributionChannels[0].crxVersion, '0.5.23');
});

test('brew preflight needs no Cloudflare or store credentials', t => {
  const { log, run } = storeFixture(t);
  const ready = run(['brew', '--check'], { CHROME_WEB_STORE_SERVICE_ACCOUNT_JSON: '' });
  assert.equal(ready.status, 0, ready.stderr);
  assert.deepEqual(JSON.parse(ready.stdout), { surface: 'brew', version: '0.6.6', preflight: 'local-inputs-only', published: false });
  assert.equal(readFileSync(log, 'utf8'), '');
});

test('brew release updates and verifies the Homebrew cask for the product version only', t => {
  const { log, run } = storeFixture(t);
  const result = run(['brew'], { CHROME_WEB_STORE_SERVICE_ACCOUNT_JSON: '' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['cask 0.6.6']);
  assert.deepEqual(JSON.parse(result.stdout.trim().split('\n').at(-1) ?? ''), { surface: 'brew', version: '0.6.6', sha256: 'f'.repeat(64) });
  const dirty = run(['brew'], { DIRTY: '1' });
  assert.notEqual(dirty.status, 0);
  assert.match(dirty.stderr, /CLEAN_WORKTREE_REQUIRED/);
});
