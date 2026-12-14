# Noscratch Mac release

Product source remains private. This path prepares signed/notarized distribution artifacts; it never uploads/publishes. Local `terminal:install` remains an ad-hoc development installation, with live native/store updating disabled. First verified target is macOS arm64; x64 needs matching build/verification.

## One-time Mac setup

Xcode/notarytool/stapler are already present on the development Mac checked2026-10-25. A registered Apple Account alone does not provide a local signing identity: use a paid Apple Developer Program team with certificate creation privileges.

1. Xcode Settings → Accounts: add the developer Apple Account, select the team, Manage Certificates → + → Developer ID Application. Apple requires Account Holder for the locally created Developer ID certificate route. If using an existing certificate from another Mac, both certificate AND its private key are needed; importing only a .cer is insufficient.
2. Run `security find-identity -v -p codesigning`; find the full Developer ID Application identity. Keep the private key in the login keychain.
3. account.apple.com → Sign-In and Security → App-Specific Passwords: create a notarization password.
4. Run `xcrun notarytool store-credentials slack-terminal-notary` interactively. Enter Apple Account, app-specific password and developer Team ID. Leave the password out of command arguments, source, logs and chat. Credentials are validated/stored in Keychain by Apple tooling.
5. Team ID is available in Apple Developer Membership details. If certificate creation is unavailable, confirm team role/membership; do not revoke unrelated existing certificates or alter Orca signing credentials.

Official references:
- https://developer.apple.com/help/account/certificates/create-developer-id-certificates/
- https://support.apple.com/102654
- https://developer.apple.com/documentation/technotes/tn3147-migrating-to-the-latest-notarization-tool

## Configure and build

Configure non-secret values in your release shell: `SLACK_TERMINAL_SIGN_IDENTITY` (the exact certificate identity above), `SLACK_TERMINAL_NOTARY_PROFILE=slack-terminal-notary`, `SLACK_TERMINAL_UPDATE_FEED_URL` (public HTTPS directory containing latest-mac.yml and its versioned files; `pnpm release:mac` fixes it to `https://noscratch.nowly.co.jp/releases/stable`), and optional `SLACK_TERMINAL_CHROME_STORE_URL` (an actual published item's chromewebstore.google.com/detail URL; the store item `aegmikojilonbnbfahefjbgjeiofnimc` is published and updated by `pnpm release:store`, but this URL is not configured yet, so `storeUrl` stays null). These are product-specific operator inputs; the repository supplies no guessed public endpoint.

Update product-version.json once per release; buildNumber and stable app version must increase. Build providers, terminal and extension, then local-runtime artifact with `SLACK_TERMINAL_BUNDLE_NODE` and `SLACK_TERMINAL_NODE_LICENSE` pointing at the matching standalone Node+license. No source checkout or global Node/pnpm is needed by recipients.

Run `pnpm --dir apps/desktop terminal:release:check` for configured environment and installed certificate presence. It does NOT prove notarization credentials authenticated or that any release is ready. Run `pnpm --dir apps/desktop terminal:release` to sign/notarize and build. It outputs a staging/dist path and `published:false`. Nested payload signing occurs before inventory sealing; never re-sign the sealed runtime without resealing. The final app's updater metadata is written before signing, not delegated to electron-builder's --prepackaged path (which skips app signing and updater-config hooks).

Release assets: notarized app in update ZIP, signed/notarized/stapled final DMG, byte-exact blockmaps and latest-mac.yml. Do not upload stale metadata from before notarization. Upload all versioned payloads before making the new manifest visible; use actual external download testing without GitHub credentials. This build-only script does not publish. The root `pnpm release:mac` command performs authorized distribution after an authorized main merge, as described in [release operations](../../../docs/release.md). Creating a repository or a new destination remains outside that command.

## Verification before external distribution

Use a controlled feed for signed A→B, including download retry, active-session deferral, explicit safe restart, correct app/runtime version, pairing/workspace/auth preservation and new terminal after update. Test from a clean Mac without the source checkout. Existing Codex CLI installation/authentication remains a separate prerequisite. Retain previous release/app and owned runtime recovery snapshots. Do not claim mocked signing or injected updater events establish Apple's acceptance.

Chrome is distributed as a manual ZIP without a manifest `key`. Its unpacked ID is derived from the folder the user loads it from (`~/Noscratch/Noscratch-Chrome` is recommended, not required). The fixed allowed IDs (the legacy keyed ID `pjkdpflanamfnnagnjidmjgnlmflhpgn`, the path-derived ID of `~/Noscratch/Noscratch-Chrome` and the Chrome Web Store ID) are defined in `packages/slack-terminal-runtime/src/extension-origins.cts`. The running service also discovers unpacked Noscratch builds in Chrome's profiles (`extension-discovery.cts`) and rewrites the native host's `allowed_origins` and the browser bridge descriptor (`extension-allowlist.cts`). The extension package contains all executable JS, so do not replace extension files from the native installer. See [open questions](../../../docs/product/scrum-domain-modeling/open-questions.md). Chrome changes can arrive after native; keep compatible protocol/capability overlap. Pending tools, uncertain mutation receipts and open panels defer controlled reload rather than losing work.

## Noscratch rename (0.5.1)

Public name/app bundle is now Noscratch / Noscratch.app; new releases use Noscratch-<version>-arm64 filenames. Bundle identity, profile, native host and updater cache identity stay stable for compatibility; the extension ID is folder-derived since the manifest `key` was removed (the legacy ID stays allowed). Canonical feed: https://noscratch.nowly.co.jp/releases/stable. Historical https://slack-terminal.nowly.co.jp feed and0.5.0 assets remain served by the same Worker/R2.

Manual DMG migration: save and finish work, quit the old app, keep Slack Terminal.app as a backup outside Applications, then install Noscratch.app. Do not run both app bundles. The existing profile/pairing is retained. The owned local installer detects both paths, validates the previous bundle ID, refuses duplicates/running processes, and restores the original path on failed swap. Actual signed0.5.0→0.5.1 Squirrel migration is not established by these installer tests; keep that acceptance gate separate.
