# Noscratch context map

Checked against source on 2026-11-06. Paths omit extensions (see [big picture](big-picture.md)).

| Context | Owner | Contract |
| --- | --- | --- |
| Shared runtime | `packages/slack-terminal-runtime` | sessions/PTY (`sessions`, `output-framer`, `user-input`), Codex/Claude processes (`codex-process`, `codex-worker`, `claude-process`), settings and preferences, reply receipts and operation ledger, protocol schemas (`contracts`), MCP gateway, browser bridge and supervisor, service owner/LaunchAgent, native host, observability |
| CLI / service client | `apps/local-server` | `cli` (install/doctor/start/status/stop, managed folders), `llm-readiness`, `llm-doctor`, `app-presence` |
| Providers | `packages/slack-terminal-providers` | schema-validated Slack/Chatwork/Gmail adapters and catalog; esbuild emits browser IIFE plus a Node catalog module, validates manifest tool names and hashes adapter bytes |
| Chrome extension | `apps/browser-extension/terminal` | `worker` (sender validation, setup tab, update gate, trusted storage), `permissions`, `execute` (target freeze), `offscreen` (bridge, receipts), `inline-panel-registry`, `setup`/`setup-state`/`onboarding`, `side-panel`, classic content scripts (`slack-context`, `chatwork-context`, `gmail-context`, `reply-preparation`, `inline-panels`, `content`) |
| Terminal UI | `apps/desktop/terminal` | React entrypoints for the Mac window, inline panel and extension (`entry`, `inline-entry`, `extension-entry`), transports, xterm `TerminalPane` |
| Mac app | `apps/desktop` (`main`, `preload`, `terminal/desktop`, `service-client`, `native-updates`, `updater`, `startup`) | Electron client of the runtime; renderer IPC global `window.noscratch` (terminal UI mode) with `noscratch:*` channels |
| Packaging and release | `apps/desktop/{build-terminal,build-terminal-extension,package-terminal,package-terminal-extension.py,install-terminal,release-terminal}`, `apps/desktop/release/*`, `scripts/release` | build, sign, notarize, local install, publish wrapper |
| Runtime artifact | `tooling/local-runtime` (`build`, `install`, `recovery`, `bootstrap`, `smoke`, `verify-independent-build`, `acceptance/`) | standalone Node + runtime + extension artifact with hashes and notices |
| Landing | `apps/landing` | Vinext/Cloudflare Worker: landing, `/privacy` (`app/privacy/page.tsx`), downloads, update descriptors, publishers (`scripts/publish-release`, `publish-chrome`) |
| Reusable libraries | `packages/browser-shared`, `packages/plugin-sdk`, `tooling/plugin-tools`, `tooling/browser-build` | retained Dwarf/OpenTabs libraries; not part of the Noscratch runtime graph except the plugin-tools page-namespace rewrite used by the provider build |

## Runtime ↔ extension

- Native Messaging host `com.nowly.slack_terminal` (under Chrome `NativeMessagingHosts`) bootstraps the connection; only the origins from `extension-origins` are allowed: the legacy keyed ID `pjkdpflanamfnnagnjidmjgnlmflhpgn`, the Chrome Web Store ID `aegmikojilonbnbfahefjbgjeiofnimc` (from Mac 0.5.23), and the path-derived ID of `~/Noscratch/Noscratch-Chrome`. The same check applies to the native host argument, the terminal-server and browser-bridge WebSocket Origin, and the native host `allowed_origins` written by install. The extension has no `manifest.key`.
- Service descriptor and native bootstrap use protocol version 2 (min = max = 2). Loopback random ports: terminal WS `/terminal`, browser bridge `/ws` plus health. Health `productId` and WS subprotocol are `noscratch`; legacy `slack-terminal` is still accepted. Maximum bridge payload 2 MiB.
- Product MAIN-world adapters use the `__slackTerminalOpenTabs` registry through a compile-time rewrite (`tooling/plugin-tools/src/page-namespace`); generic `__openTabs` remains only in generic builds.
- Classic content scripts remain import-free bundled IIFEs with manifest order/global contracts; worker and offscreen output is browser ESM.
- Chrome trusted storage keys: `noscratchPermissions`, `noscratchInlineSessions`, `slackTerminalUpdate`, `slackTerminalUncertainMutations`, `slackTerminalIdentity`.

## Runtime ↔ LLM

- Codex: `--remote <app-server> --no-alt-screen --sandbox danger-full-access --ask-for-approval never -C <cwd>` (`codex-process`). Shell confinement is not promised.
- Claude: `--strict-mcp-config` with a per-session MCP config, `--setting-sources ''`, hooks, plugins and slash commands disabled, tools limited to Read, Glob, Grep and `mcp__noscratch__*` (`claude-process`).
- Executables resolve from `service-install.json`, then `PATH`, `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin` (`llm-readiness`, `sessions`). The installer records the verified absolute Codex path and never changes global Codex/MCP settings.

## Profile and installation

- Profile `~/Library/Application Support/Slack Terminal` (0700; descriptor 0600). Files include `workspace-folders.json`, reply preferences, `service-install.json`, `browser-bridge-install.json` (legacy `opentabs-install.json` is read only as backup/recovery input), `service-stopped.json`, `runtime/versions/<hash>`, `runtime/current`, `bin/`.
- Development checkouts use `.dwarf/terminal/profile`; a disposable worktree must never become the installed profile or service root.
- `packages/slack-terminal-runtime/src/installed-versions` reads `artifact.json` with its own no-follow reader so the private settings size guard stays intact.
- The packaged app's executable is renamed to the brand name so `app.isPackaged` is true and updater config is valid (`package-terminal`).

## Versions, brand and release

- `product-version.json` is the only version owner for Mac and Chrome; the Chrome builder and ZIP packager read it and the packager rejects a mismatched manifest. `buildNumber` is Mac-only.
- `product-brand.json` owns name, bundle name, file prefix and canonical origin.
- Signing inputs: `SLACK_TERMINAL_SIGN_IDENTITY`, `SLACK_TERMINAL_NOTARY_PROFILE` (historically `slack-terminal-notary`), fixed feed `https://noscratch.nowly.co.jp/releases/stable`; Cloudflare `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_R2_PARENT_ACCESS_KEY_ID`. R2 writes use S3 conditional PUT because the Cloudflare REST object endpoint ignores `If-None-Match`.
- Public routes: `/releases/stable/release.json`, `/releases/stable/latest-mac.yml`, `/releases/chrome/stable/release.json`, `/releases/chrome/versions/<version>/Noscratch-Chrome-<version>.zip`. No Chrome Web Store item; `storeUrl` defaults to null.

## Observability

`product-observability.json` key `posthogToken` (shared PostHog US project `nowly-shared` 707086, public project API token `phc_…`; override `NOSCRATCH_POSTHOG_TOKEN`). Every event carries `product: "noscratch"` and a `noscratch:`-prefixed fingerprint so issues never merge with other products in the shared project. An empty or invalid token disables reporting. Reports are PostHog `$exception` events POSTed with `fetch` to `https://us.i.posthog.com/i/v0/e/` with `$process_person_profile: false`, `$geoip_disable: true`, a random `distinct_id` per event and `$exception_fingerprint` `noscratch:<code>:<surface>:<operation>`. They carry only fixed code, surface, operation and release: no raw exception text, stack, breadcrumbs, conversation text, prompts, terminal output, paths or credentials. Limits: one per key per 60 s and 50 per hour per process; the extension worker sends at most one per 60 s (`observability`, `worker`). The public privacy policy is `apps/landing/app/privacy/page.tsx` at `/privacy` (publisher 合同会社nowly).

## Workspace boundaries

- One root pnpm workspace and lockfile; internal packages are consumed as `workspace:` source exports without a build step.
- Native upstream attribution is kept in [cleanup provenance](../../cleanup/provenance/README.md); OpenTabs-derived code keeps its own LICENSE.
