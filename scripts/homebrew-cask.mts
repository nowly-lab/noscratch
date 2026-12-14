import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

// Homebrew Cask `noscratch` in the public tap nowly-lab/homebrew-tap.
// The tap's own workflow rewrites the cask from the public release.json; this module only
// starts that workflow and proves the cask now points at the published DMG.
export const TAP_REPOSITORY = 'nowly-lab/homebrew-tap';
export const TAP_WORKFLOW = 'update-cask.yml';
export const CASK_PATH = 'Casks/noscratch.rb';
export const RELEASES = 'https://noscratch.nowly.co.jp/releases';
// Homebrew installs Noscratch into the person's own ~/Applications, never /Applications: no administrator
// rights, and the app still passes Electron's isInApplicationsFolder (self-update and the service).
export const APP_TARGET = '~/Applications/Noscratch.app';
const POLL_MS = 15_000;
const TIMEOUT_MS = 20 * 60_000;

export type Cask = { version: string; sha256: string; appTarget: string | null };
export type DmgAsset = { name: string; size: number; sha512: string };
export type VerifyCaskInput = {
  version: string;
  dispatch: () => void;
  readCask: () => Promise<string>;
  fetchJson: (url: string) => Promise<unknown>;
  download: (url: string) => Promise<Uint8Array>;
  // URL of the dispatched tap workflow run once it has ended without success, otherwise null.
  failedRun: () => Promise<string | null>;
  pollMs?: number;
  timeoutMs?: number;
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export function readCask(text: string): Cask {
  const version = /^ {2}version "(\d+\.\d+\.\d+)"$/m.exec(text)?.[1];
  const sha256 = /^ {2}sha256 "([0-9a-f]{64})"$/m.exec(text)?.[1];
  if (!version || !sha256) throw Error('CASK_UNREADABLE');
  const appTarget = /^ {2}app "Noscratch\.app", target: "([^"]+)"$/m.exec(text)?.[1] ?? null;
  return { version, sha256, appTarget };
}

export function dmgAsset(release: unknown, version: string): DmgAsset {
  const name = `Noscratch-${version}-arm64.dmg`;
  if (!isRecord(release) || release.version !== version || !Array.isArray(release.assets)) throw Error('MAC_RELEASE_REQUIRED');
  const asset = release.assets.find(item => isRecord(item) && item.name === name && item.kind === 'dmg');
  if (!isRecord(asset) || typeof asset.size !== 'number' || typeof asset.sha512 !== 'string') throw Error('MAC_RELEASE_REQUIRED');
  return { name, size: asset.size, sha512: asset.sha512 };
}

type WaitForCask = Pick<VerifyCaskInput, 'version' | 'readCask' | 'failedRun'> & { pollMs: number; timeoutMs: number };
async function waitForCask({ version, readCask: read, failedRun, pollMs, timeoutMs }: WaitForCask): Promise<Cask> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const cask = readCask(await read());
    if (cask.version === version) return cask;
    const failed = await failedRun();
    if (failed) throw Error(`CASK_WORKFLOW_FAILED ${failed}`);
    if (Date.now() >= deadline) throw Error('CASK_NOT_UPDATED');
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
}

export async function verifyCask({ version, dispatch, readCask: read, fetchJson, download, failedRun, pollMs = POLL_MS, timeoutMs = TIMEOUT_MS }: VerifyCaskInput): Promise<Cask> {
  const asset = dmgAsset(await fetchJson(`${RELEASES}/stable/release.json`), version);
  dispatch();
  const cask = await waitForCask({ version, readCask: read, failedRun, pollMs, timeoutMs });
  if (cask.appTarget !== APP_TARGET) throw Error('CASK_APP_TARGET_UNEXPECTED');
  const bytes = await download(`${RELEASES}/versions/${version}/${asset.name}`);
  if (bytes.byteLength !== asset.size || createHash('sha512').update(bytes).digest('base64') !== asset.sha512) throw Error('DMG_CHECKSUM_MISMATCH');
  if (createHash('sha256').update(bytes).digest('hex') !== cask.sha256) throw Error('CASK_SHA256_MISMATCH');
  return cask;
}

const gh = (...args: string[]) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
const request = async (url: string) => {
  const response = await fetch(url, { headers: { 'user-agent': 'noscratch-release' } });
  if (!response.ok) throw Error(`DOWNLOAD_FAILED ${response.status} ${url}`);
  return response;
};

// The newest workflow_dispatch run started since `since` (minus clock skew), if it failed. A cancelled run was
// replaced by a queued run that will still update the cask, so it is not a failure.
export function failedRunSince(runs: unknown, since: number): string | null {
  if (!Array.isArray(runs)) return null;
  const run = runs.find(item => isRecord(item) && typeof item.createdAt === 'string' && Date.parse(item.createdAt) >= since - 60_000);
  if (!isRecord(run) || run.status !== 'completed' || run.conclusion === 'success' || run.conclusion === 'cancelled' || typeof run.url !== 'string') return null;
  return run.url;
}

// pnpm release brew: start the tap's update workflow, then prove the cask names the published DMG.
export function releaseHomebrewCask(version: string): Promise<Cask> {
  let dispatchedAt = Date.now();
  return verifyCask({
    version,
    dispatch: () => {
      dispatchedAt = Date.now();
      gh('workflow', 'run', TAP_WORKFLOW, '--repo', TAP_REPOSITORY);
    },
    failedRun: async () => {
      const runs: unknown = JSON.parse(gh('run', 'list', '--repo', TAP_REPOSITORY, '--workflow', TAP_WORKFLOW, '--event', 'workflow_dispatch', '--limit', '5', '--json', 'createdAt,status,conclusion,url'));
      return failedRunSince(runs, dispatchedAt);
    },
    readCask: async () => gh('api', '-H', 'Accept: application/vnd.github.raw', `repos/${TAP_REPOSITORY}/contents/${CASK_PATH}`),
    fetchJson: async url => {
      const release: unknown = await (await request(url)).json();
      return release;
    },
    download: async url => new Uint8Array(await (await request(url)).arrayBuffer()),
  });
}
