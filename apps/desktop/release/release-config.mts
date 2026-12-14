import { createRequire } from 'node:module';

// Tooling runs as erasable ESM and cannot include the CommonJS TypeScript sources in
// its program, so it loads the emitted desktop validator (terminal/updater.cts →
// updater.cjs; compile tsconfig.node.json first). That module stays the single
// release-config schema; this declares the validated shape it returns.
export interface ReleaseConfig {
  version: 1;
  mode: 'development' | 'release';
  appVersion: string;
  feedUrl: string | null;
  storeUrl: string | null;
}
interface ReleaseConfigValidator { validateReleaseConfig(raw: unknown): ReleaseConfig }
function isReleaseConfigValidator(value: unknown): value is ReleaseConfigValidator {
  return typeof value === 'object' && value !== null && 'validateReleaseConfig' in value && typeof value.validateReleaseConfig === 'function';
}
const updater: unknown = createRequire(import.meta.url)('../terminal/updater.cjs');
if (!isReleaseConfigValidator(updater)) throw Error('Desktop release-config validator unavailable; run tsc -p tsconfig.node.json');
export const validateReleaseConfig: ReleaseConfigValidator['validateReleaseConfig'] = updater.validateReleaseConfig;
