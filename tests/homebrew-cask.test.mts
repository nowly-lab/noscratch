import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { APP_TARGET, dmgAsset, failedRunSince, readCask, verifyCask } from '../scripts/homebrew-cask.mts';

const dmg = new TextEncoder().encode('fixture dmg bytes');
const sha256 = createHash('sha256').update(dmg).digest('hex');
const sha512 = createHash('sha512').update(dmg).digest('base64');
const appLine = (target: string | null) => (target === null ? '  app "Noscratch.app"' : `  app "Noscratch.app", target: "${target}"`);
const cask = (version: string, sum: string, target: string | null = APP_TARGET) => `cask "noscratch" do
  version "${version}"
  sha256 "${sum}"

  url "https://noscratch.nowly.co.jp/releases/versions/#{version}/Noscratch-#{version}-arm64.dmg"

${appLine(target)}
end
`;
const release = (version: string, asset: { size?: number; sha512?: string } = {}) => ({
  version,
  assets: [
    { name: `Noscratch-${version}-arm64.zip`, size: 1, sha512: 'zip', kind: 'zip' },
    { name: `Noscratch-${version}-arm64.dmg`, size: asset.size ?? dmg.byteLength, sha512: asset.sha512 ?? sha512, kind: 'dmg' },
  ],
});

test('readCask returns the version, sha256 and app target of the cask', () => {
  assert.equal(APP_TARGET, '~/Applications/Noscratch.app');
  assert.deepEqual(readCask(cask('0.6.9', sha256)), { version: '0.6.9', sha256, appTarget: '~/Applications/Noscratch.app' });
  assert.deepEqual(readCask(cask('0.6.9', sha256, null)), { version: '0.6.9', sha256, appTarget: null });
});

test('readCask refuses a cask without a version or a sha256', () => {
  assert.throws(() => readCask('cask "noscratch" do\n  version "0.6.9"\nend\n'), /CASK_UNREADABLE/);
  assert.throws(() => readCask(`cask "noscratch" do\n  sha256 "${sha256}"\nend\n`), /CASK_UNREADABLE/);
  assert.throws(() => readCask(cask('0.6.9', 'not-a-sum')), /CASK_UNREADABLE/);
});

test('dmgAsset returns the DMG of the published version', () => {
  assert.deepEqual(dmgAsset(release('0.6.9'), '0.6.9'), { name: 'Noscratch-0.6.9-arm64.dmg', size: dmg.byteLength, sha512 });
});

test('dmgAsset refuses a release that is not the product version or has no DMG', () => {
  assert.throws(() => dmgAsset(release('0.6.8'), '0.6.9'), /MAC_RELEASE_REQUIRED/);
  assert.throws(() => dmgAsset({ version: '0.6.9', assets: [] }, '0.6.9'), /MAC_RELEASE_REQUIRED/);
  assert.throws(() => dmgAsset('not json', '0.6.9'), /MAC_RELEASE_REQUIRED/);
});

type Fixture = { casks: string[]; release?: unknown; bytes?: Uint8Array; failed?: string | null };
function deps({ casks, release: published = release('0.6.9'), bytes = dmg, failed = null }: Fixture) {
  const calls: string[] = [];
  let reads = 0;
  return {
    calls,
    input: {
      version: '0.6.9',
      pollMs: 0,
      timeoutMs: 50,
      dispatch: () => { calls.push('dispatch'); },
      readCask: async () => { calls.push('cask'); return casks[Math.min(reads++, casks.length - 1)] ?? ''; },
      fetchJson: async (url: string) => { calls.push(url); return published; },
      download: async (url: string) => { calls.push(url); return bytes; },
      failedRun: async (): Promise<string | null> => failed,
    },
  };
}

test('verifyCask dispatches the tap update, waits for the cask and checks it against the public DMG', async () => {
  const { calls, input } = deps({ casks: [cask('0.6.8', '0'.repeat(64)), cask('0.6.9', sha256)] });
  assert.deepEqual(await verifyCask(input), { version: '0.6.9', sha256, appTarget: APP_TARGET });
  assert.deepEqual(calls, [
    'https://noscratch.nowly.co.jp/releases/stable/release.json',
    'dispatch',
    'cask',
    'cask',
    'https://noscratch.nowly.co.jp/releases/versions/0.6.9/Noscratch-0.6.9-arm64.dmg',
  ]);
});

test('verifyCask refuses before dispatching when the Mac release is not published', async () => {
  const { calls, input } = deps({ casks: [cask('0.6.9', sha256)], release: release('0.6.8') });
  await assert.rejects(verifyCask(input), /MAC_RELEASE_REQUIRED/);
  assert.equal(calls.includes('dispatch'), false);
});

test('verifyCask refuses a DMG whose size or SHA-512 differs from release.json', async () => {
  await assert.rejects(verifyCask(deps({ casks: [cask('0.6.9', sha256)], release: release('0.6.9', { size: 1 }) }).input), /DMG_CHECKSUM_MISMATCH/);
  await assert.rejects(verifyCask(deps({ casks: [cask('0.6.9', sha256)], release: release('0.6.9', { sha512: 'AAAA' }) }).input), /DMG_CHECKSUM_MISMATCH/);
});

test('verifyCask refuses a cask whose sha256 is not the DMG sha256', async () => {
  await assert.rejects(verifyCask(deps({ casks: [cask('0.6.9', 'f'.repeat(64))] }).input), /CASK_SHA256_MISMATCH/);
});

test('verifyCask refuses a cask that does not install into ~/Applications, before downloading the DMG', async () => {
  for (const target of [null, '/Applications/Noscratch.app', '~/Desktop/Noscratch.app']) {
    const { calls, input } = deps({ casks: [cask('0.6.9', sha256, target)] });
    await assert.rejects(verifyCask(input), /CASK_APP_TARGET_UNEXPECTED/);
    assert.equal(calls.some(call => call.endsWith('.dmg')), false);
  }
});

test('verifyCask stops when the cask never reaches the version', async () => {
  await assert.rejects(verifyCask(deps({ casks: [cask('0.6.8', sha256)] }).input), /CASK_NOT_UPDATED/);
});

test('verifyCask stops with the run URL as soon as the dispatched tap workflow fails', async () => {
  const url = 'https://github.com/nowly-lab/homebrew-tap/actions/runs/1';
  const { input } = deps({ casks: [cask('0.6.8', sha256)], failed: url });
  await assert.rejects(verifyCask({ ...input, timeoutMs: 60_000 }), new RegExp(`CASK_WORKFLOW_FAILED ${url}`));
});

test('failedRunSince reports only a finished, unsuccessful run started after the dispatch', () => {
  const since = Date.parse('2026-12-08T06:00:00Z');
  const run = (createdAt: string, status: string, conclusion: string) => ({ createdAt, status, conclusion, url: `https://example.test/${createdAt}` });
  assert.equal(failedRunSince([run('2026-12-08T06:00:05Z', 'completed', 'failure')], since), 'https://example.test/2026-12-08T06:00:05Z');
  assert.equal(failedRunSince([run('2026-12-08T06:00:05Z', 'in_progress', '')], since), null);
  assert.equal(failedRunSince([run('2026-12-08T06:00:05Z', 'completed', 'success')], since), null);
  // A cron run queued behind it replaces a pending dispatch run, which then ends cancelled: keep waiting.
  assert.equal(failedRunSince([run('2026-12-08T06:00:05Z', 'completed', 'cancelled')], since), null);
  assert.equal(failedRunSince([run('2026-12-08T05:30:00Z', 'completed', 'failure')], since), null);
  assert.equal(failedRunSince('not json', since), null);
});
