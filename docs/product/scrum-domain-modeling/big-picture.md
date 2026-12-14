# Noscratch big picture

Repository: `nowly-lab/noscratch` (public since 2026-12-13, no license; history before that is in the private `nowly-lab/noscratch-internal`). Checked against source on 2026-11-06. Module paths below omit file extensions because owned JavaScript is being converted in place to strict TypeScript (`.cjs`→`.cts`, `.mjs`→`.mts`, `.js`→`.ts`).

The seven living documents are this file, [domain glossary](domain-glossary.md), [commands and events](event-command-map.md), [workflows](workflow-models.md), [context map](context-map.md), [open questions](open-questions.md) and [backlog](backlog-breakdown.md). Operations live in [release](../../release.md), [shared local runtime](../../local-runtime.md), [development](../../development/README.md) and [Mac signing](../../../apps/desktop/release/README.md).

## Product

Noscratch puts the user's own Claude Code or Codex CLI (installed and logged in separately) into a terminal directly beside a Slack or Chatwork message, an X post or the X home composer, or in a Gmail message header, inside Chrome. The user clicks the reply CTA `自分のLLMで安全に送信` (on X: `LLMでリプライ` / `LLMで引用` on posts and `LLMでポスト` beside the home composer); the LLM reads the exact bound conversation through product tools, prints one reply candidate per selected role in the terminal, and sends only when the user explicitly instructs it in that session. Gmail is read-only. X never posts directly: `x__open_composer` opens X's official Web Intent composer (`https://x.com/intent/post`) in a new tab for a reply or new post, or clicks the bound post's repost → 「引用する」 to open X's quote dialog, with the final text; the user presses Post on X. Tool access is per provider/tool Ask/Auto/Off, falling back to Auto (`apps/browser-extension/terminal/permissions`).

"Local" does not mean offline: conversation text given to the LLM is sent to that LLM's AI service. Noscratch has no relay cloud of its own; optional PostHog error tracking receives only fixed error codes (see [context map](context-map.md#observability)).

```mermaid
flowchart LR
  User --> Ext[Chrome extension\napps/browser-extension/terminal]
  Ext <-->|Native Messaging bootstrap| Host[native host\ncom.nowly.slack_terminal]
  Ext <-->|loopback WS /terminal, /ws| Runtime[shared runtime service\npackages/slack-terminal-runtime]
  Host --> Runtime
  CLI[CLI apps/local-server] --> Runtime
  App[Noscratch.app\napps/desktop] <--> Runtime
  Runtime --> LLM[Claude Code / Codex sessions]
  LLM <-->|MCP mcp__noscratch__*| Runtime
  Runtime -->|8 provider tools| Ext
  Ext --> Pages[Slack / Chatwork / Gmail / X tabs]
  Landing[apps/landing Worker] -->|downloads, update feed, /privacy| User
```

One shared Node runtime (a profile-scoped LaunchAgent service) owns terminal sessions, per-reply LLM sessions, settings, receipts/operation ledger, the MCP gateway and the authenticated browser bridge. The CLI, Native Messaging host, extension and optional Electron app are clients; quitting the app only disconnects it. Only the extension starts reply sessions; the Mac app lists, operates (typing takes input control, as in the extension) and stops them.

## Deliverables and identities

| Deliverable | Source | Identity |
| --- | --- | --- |
| Mac app (arm64, signed/notarized DMG + updater ZIP) | `apps/desktop`, embeds the runtime artifact from `tooling/local-runtime` | `/Applications/Noscratch.app` (legacy `/Applications/Slack Terminal.app` is migration input only), bundle ID `com.nowly.slack-terminal`, profile `~/Library/Application Support/Slack Terminal` |
| Chrome extension (manual ZIP) | `apps/browser-extension/terminal`, built by `apps/desktop/build-terminal-extension` | no `manifest.key`; ID derived from the unpacked folder `~/Noscratch/Noscratch-Chrome` (legacy keyed ID `pjkdpflanamfnnagnjidmjgnlmflhpgn` still allowed); allowed list in `packages/slack-terminal-runtime/src/extension-origins.cts`; Chrome Web Store item `aegmikojilonbnbfahefjbgjeiofnimc` (allowed from Mac 0.5.23) |
| Landing/update site | `apps/landing` | https://noscratch.nowly.co.jp (alias https://slack-terminal.nowly.co.jp), Worker `slack-terminal-downloads`, R2 `slack-terminal-releases` |

`product-version.json` (0.5.23, build 25 at inspection) is the single version owner for Mac and Chrome; `product-brand.json` owns the visible name, bundle name, file prefix and canonical origin. Releases are `pnpm release:web|mac|chrome` ([release operations](../../release.md)). Source version is not proof of a published or installed version.

## Independence from the template (SE-006)

The product build graph is desktop, owned extension, local-server, runtime, providers and local-runtime tooling. It excludes the OpenTabs framework: `tooling/local-runtime/build` refuses any `@opentabs-dev/*` dependency and `tooling/local-runtime/verify-independent-build` rebuilds in a temporary tree without the cloned framework. The Slack/Chatwork adapters in `packages/slack-terminal-providers` are adapted MIT code from opentabs-dev/opentabs (notices in `packages/slack-terminal-providers/THIRD_PARTY_LICENSES.txt` and the artifact's `notices/inventory.json`); the Gmail adapter is product-owned. Capability limits are in the [glossary](domain-glossary.md#provider-capabilities).

## Origin

The repository was bootstrapped on 2026-10-21 from Dwarf main `22fe9b025d65b097b631a66174a3a9608e87750c` (that history is in `nowly-lab/noscratch-internal`). Libraries kept from it: `packages/browser-shared`, `packages/plugin-sdk`, `tooling/plugin-tools` and `tooling/browser-build`. The reusable Dwarf core (`packages/core`, `packages/ui`) and its API host `apps/web` were removed before publication on 2026-12-13; they stay in the private Dwarf repository and in `nowly-lab/noscratch-internal`.

Retired template surfaces (not destinations, do not reintroduce): generic OpenTabs extension, MCP server, browser CLI/create-plugin, iOS app, Dwarf sandbox (`scripts/dwarf.py`, `tooling/sandbox`, process-compose, root `pnpm dev`/`sandbox:*`), desktop sandbox mode, Web UI screens and Web E2E, and the Dwarf core with its API host. Earlier plans, specs, handoffs and verification reports were folded into these documents and removed; they and the raw evidence (JSON, screenshots, logs under `docs/verification` and `docs/qa`) remain in the private `nowly-lab/noscratch-internal`.
