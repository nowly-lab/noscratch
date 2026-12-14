import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
type Surface = 'web' | 'mac' | 'brew' | 'chrome' | 'store';
const isSurface = (value: string | undefined): value is Surface =>
  value === 'web' || value === 'mac' || value === 'brew' || value === 'chrome' || value === 'store';
const [surface, ...flags] = process.argv.slice(2);
const check = flags.length === 1 && flags[0] === '--check';
// Read-only Chrome Web Store state (submitted/published versions, review state).
const status = surface === 'store' && flags.length === 1 && flags[0] === '--status';
if (!isSurface(surface) || (flags.length && !check && !status)) {
  throw Error('Use pnpm release <web|mac|brew|chrome|store> [--check] (store also takes --status)');
}
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const origin = 'https://github.com/nowly-lab/noscratch.git';
if (git('remote', 'get-url', '--push', 'origin') !== origin || git('remote', 'get-url', 'origin') !== origin) {
  throw Error('NOSCRATCH_ORIGIN_REQUIRED');
}
const storeModule = new URL('./chrome-web-store.mts', import.meta.url).href;
const storeAccount = () => {
  const value = process.env.CHROME_WEB_STORE_SERVICE_ACCOUNT_JSON;
  if (!value) throw Error('CHROME_WEB_STORE_SERVICE_ACCOUNT_JSON_REQUIRED');
  return value;
};
if (status) {
  const { readStoreStatus } = await import(storeModule);
  console.log(JSON.stringify(await readStoreStatus(storeAccount()), null, 2));
  process.exit(0);
}
if (git('status', '--porcelain')) throw Error('CLEAN_WORKTREE_REQUIRED');
if (!check) git('fetch', '--no-tags', 'origin', 'main');
const main = check ? 'origin/main' : 'FETCH_HEAD';
if (git('rev-parse', 'HEAD') !== git('rev-parse', main)) throw Error('MERGED_MAIN_HEAD_REQUIRED');
// brew needs only the person's authenticated gh: the tap's workflow does the writing.
const required = surface === 'store' ? ['CHROME_WEB_STORE_SERVICE_ACCOUNT_JSON'] : surface === 'brew' ? [] : ['CLOUDFLARE_API_TOKEN'];
if (surface === 'mac' || surface === 'chrome') required.push('CLOUDFLARE_R2_PARENT_ACCESS_KEY_ID');
if (surface === 'mac') required.push('SLACK_TERMINAL_SIGN_IDENTITY', 'SLACK_TERMINAL_NOTARY_PROFILE');
for (const name of required) if (!process.env[name]) throw Error(name + '_REQUIRED');
const product: unknown = JSON.parse(readFileSync(new URL('../product-version.json', import.meta.url), 'utf8'));
const version = typeof product === 'object' && product !== null && 'version' in product ? product.version : undefined;
const run = (...args: string[]) => execFileSync('pnpm', args, { cwd: root, stdio: 'inherit' });
if (surface === 'mac') {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw Error('VERIFIED_MAC_ARM64_HOST_REQUIRED');
  const feed = 'https://noscratch.nowly.co.jp/releases/stable';
  if (process.env.SLACK_TERMINAL_UPDATE_FEED_URL && process.env.SLACK_TERMINAL_UPDATE_FEED_URL !== feed) {
    throw Error('NOSCRATCH_FEED_REQUIRED');
  }
  process.env.SLACK_TERMINAL_UPDATE_FEED_URL = feed;
  run('--dir', 'apps/desktop', 'terminal:release:check');
}
if (check) {
  console.log(JSON.stringify({ surface, version, preflight: 'local-inputs-only', published: false }));
} else if (surface === 'web') {
  run('--filter', '@slack-terminal/landing', 'test');
  run('--filter', '@slack-terminal/landing', 'typecheck');
  run('--filter', '@slack-terminal/landing', 'build');
  run('--filter', '@slack-terminal/landing', 'run', 'deploy');
} else if (surface === 'brew') {
  const { releaseHomebrewCask } = await import(new URL('./homebrew-cask.mts', import.meta.url).href);
  const cask = await releaseHomebrewCask(String(version));
  console.log(JSON.stringify({ surface, version: cask.version, sha256: cask.sha256 }));
} else if (surface === 'chrome') {
  run('--dir', 'apps/desktop', 'terminal:extension');
  execFileSync('python3', ['apps/desktop/package-terminal-extension.py'], { cwd: root, stdio: 'inherit' });
  run('--dir', 'apps/landing', 'exec', 'node', 'scripts/publish-chrome.mts', `${root}.dwarf/releases/chrome/${String(version)}`);
} else if (surface === 'store') {
  run('--dir', 'apps/desktop', 'terminal:extension');
  execFileSync('python3', ['apps/desktop/package-terminal-extension.py'], { cwd: root, stdio: 'inherit' });
  const zip = readFileSync(`${root}.dwarf/releases/webstore/${String(version)}/Noscratch-WebStore-${String(version)}.zip`);
  const { submitToChromeWebStore } = await import(storeModule);
  const result = await submitToChromeWebStore({ zip, version: String(version), serviceAccountJson: storeAccount() });
  console.log(JSON.stringify({ surface, ...result }));
} else {
  run('--dir', 'apps/desktop', 'terminal:prepare');
  run('--dir', 'apps/desktop', 'test');
  run('--dir', 'apps/desktop', 'terminal:build');
  run('--dir', 'apps/desktop', 'terminal:extension');
  run('--dir', 'tooling/local-runtime', 'build');
  // Loaded by URL so this tooling project does not typecheck the desktop module graph.
  const releaseModule: unknown = await import(new URL('../apps/desktop/release-terminal.mts', import.meta.url).href);
  if (typeof releaseModule !== 'object' || releaseModule === null || !('buildRelease' in releaseModule) || typeof releaseModule.buildRelease !== 'function') throw Error('RELEASE_BUILDER_REQUIRED');
  const built: unknown = await releaseModule.buildRelease();
  const output = typeof built === 'object' && built !== null && 'output' in built ? built.output : undefined;
  if (typeof output !== 'string') throw Error('RELEASE_OUTPUT_REQUIRED');
  run('--dir', 'apps/landing', 'exec', 'node', 'scripts/publish-release.mts', output);
}
