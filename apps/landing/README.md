# Noscratch download site

Independent vinext application, deployed to **https://noscratch.nowly.co.jp** (legacy alias https://slack-terminal.nowly.co.jp). It serves the landing page, `/privacy` (`app/privacy/page.tsx`), downloads and update descriptors.

- Worker: `slack-terminal-downloads`
- R2 bucket: `slack-terminal-releases` (private; read-only delivery through Worker)
- Cloudflare account: `53037fdcbf48525b9841c197421b8de8`
- Zone: `c26273ba2cd8df86594849a0e0900b7d`

Use the root pnpm workspace: `pnpm --filter @slack-terminal/landing test`, `typecheck`, `build`, `dev`/`preview` (Vite on `127.0.0.1:4186`). Production deployment is `pnpm release:web` ([release operations](../../docs/release.md)), which runs this package's `deploy` script (`wrangler deploy --config dist/server/wrangler.json`) with the authorized `CLOUDFLARE_API_TOKEN` in the process environment. Do not put credentials in source/config/arguments. `scripts/cloudflare.mts domain` refuses an existing unrelated hostname and is idempotent for this Worker.

`build` ends with `scripts/check-rsc.mts`, which fails when any React Server Components server decoder in `dist/server` lacks the CVE-2026-126187 fix (react-server-dom-webpack 19.3.1 / 19.2.9). `@vitejs/plugin-rsc` ships its own vendored copy of that package, so the lockfile alone does not show which copy the Worker runs. If a React upgrade changes the marker strings in `src/rsc-guard.ts`, update them from the new release rather than removing the check.

## Release publication

Native release build uses the canonical feed `https://noscratch.nowly.co.jp/releases/stable` (fixed by `scripts/release`), the actual Developer ID Application identity, and the product's Keychain notarization profile. Build and verify the app and final DMG first. The local installer remains separate from public release publication.

Run `node scripts/publish-release.mts <absolute-release-dist-directory>` from this directory with `CLOUDFLARE_API_TOKEN` and the authorized existing R2 parent token's non-secret `CLOUDFLARE_R2_PARENT_ACCESS_KEY_ID`. The operator mints a bucket-scoped 15-minute credential in memory and uses S3 conditional writes. The Cloudflare REST object endpoint ignores `If-None-Match` (observed), so do not replace this path with unguarded REST uploads.

All payload checksums must match finalized builder metadata. Signed app execution assessment and notarized DMG validation must pass. The publisher takes a remote create-only `control/publish-lock`, rejects older stable versions (including partially promoted manifest), checks existing immutable objects, uploads payloads with create-only conditions and verifies bytes, writes the immutable descriptor, then conditionally promotes updater manifest and LP descriptor. Files[].url and path both use immutable versioned HTTPS URLs; blockmaps accompany the files.

A crashed publisher can leave the lock. Inspect the authoritative job/lock and current manifest/descriptor before removing it; never expire it automatically or delete another running publisher's lock. Conflicting same-version files require a new release version. Normal matching retries are safe. A retry of an older version fails closed. No mutable app files or private runtime credentials are published.

Retired launcher (2026-12-02): the npx / curl one-liners that started Noscratch without administrator rights (nowly-lab/noscratch#46) are no longer offered. `GET /run.sh` (`app/run.sh/route.ts`, `serveLauncher`) still serves `launcher/run.sh` as `text/x-shellscript`, `no-store`, but the script only prints where to download Noscratch and exits 1: npx caches a URL package forever, so every Mac that ran `npx -y https://noscratch.nowly.co.jp/noscratch.tgz` keeps a bin that fetches `/run.sh` and runs it with `sh -c` on each start. Keep `/run.sh` a `#!/bin/sh` script runnable with any arguments. `GET /noscratch.tgz` (`serveRetiredLauncherPackage`) answers 410 Gone with the same notice.

The LP shows download availability only when a strict valid descriptor exists. The Chrome Web Store item `aegmikojilonbnbfahefjbgjeiofnimc` is published and updated by `pnpm release:store` (see `docs/release.md`), but the LP does not link it yet and keeps showing Chrome Web Store distribution as pending; the LP's Chrome download is the manual ZIP install (see below). Native downloads are Apple Silicon (arm64) only.

## Noscratch branding

Canonical public site and feed are https://noscratch.nowly.co.jp and https://noscratch.nowly.co.jp/releases/stable. The old hostname remains an alias; historical0.5.0 Slack-Terminal assets stay immutable and downloadable. Worker/R2 resource names remain internal compatibility identifiers. New0.5.1 assets and app bundle use Noscratch. The parser deliberately accepts both historical and new filenames with the same version/kind checks. No formal trademark clearance is claimed.


## Initial Chrome ZIP
Build: `pnpm --dir apps/desktop terminal:extension`, then `python3 apps/desktop/package-terminal-extension.py` from repository root. Only allowlisted built runtime assets and a Japanese install/update README are packaged. The manifest has no `key` (the Chrome Web Store rejects it, and the packager fails if one is present), and `release.json` carries no `extensionId`: an unpacked ZIP's ID is derived from its folder. Users load it from `~/Noscratch/Noscratch-Chrome`, the folder the local runtime allows. No private key, profile or source checkout is included.

Publish: `node scripts/publish-chrome.mts <absolute-.dwarf/releases/chrome/version-directory>` with the same authorized environment as native publisher. Independent lock/control, immutable versions/chrome/<version> files and stable/chrome/release.json. Existing native descriptors/assets stay unchanged. Public route /releases/chrome/versions/<version>/Noscratch-Chrome-<version>.zip. Initial ZIP needs developer mode/load unpacked; no CRX direct install or automatic ZIP updates is advertised.


## Chrome side panel (0.5.3+)
Click the Noscratch toolbar icon to open Chrome's native side panel alongside the current page; drag the browser's divider to resize. The UI fills the panel instead of a fixed popup. Tool names and short Japanese explanations remain visible, with schema/details optional.

Mac and Chrome releases share the version in root `product-version.json`. The Chrome builder and ZIP packager read this same owner; the packager rejects a built manifest with a different version. `buildNumber` remains Mac-specific. Publish compatible Mac/Chrome artifacts together and preserve existing identity and data when reloading an unpacked install. Historical versions remain immutable.
