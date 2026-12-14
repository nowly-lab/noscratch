# Noscratch development

This repository is `nowly-lab/noscratch`, the Noscratch product, public since 2026-12-13 with no license (all rights reserved) (formerly Slack Terminal / Slack Extension), bootstrapped from Dwarf. Read the [product model](docs/product/scrum-domain-modeling/big-picture.md), its [backlog](docs/product/scrum-domain-modeling/backlog-breakdown.md) and the [slack-extension-tips skill](https://github.com/nowly-lab/nowly-orca/blob/main/.agents/skills/slack-extension-tips/SKILL.md). The current user request and these documents take precedence over Git history. History before publication, retired plans, reports, raw evidence (`docs/verification`, `docs/qa`), marketing data (`docs/marketing`) and PRs #1–#51 live in the private `nowly-lab/noscratch-internal`; they are provenance, not requirements or proof of current runtime acceptance.

This repository is public. Never commit credentials, screenshots of real accounts or conversations, personal data (names, email addresses, faces, Slack/Chatwork workspace or channel IDs), local paths such as `/Users/<name>`, marketing or pricing material, or code copied from other private repositories. Keep that material in `nowly-lab/noscratch-internal` or outside Git.

Keep source Dwarf and its credentials, backlog registry, deployments and app data separate. Retained `@dwarf/*`, `DWARF_*`, `.dwarf/` and CLI names are internal contracts, not a destination for writes to the source repository. Do not write to inherited destinations.

## Layout and boundaries

- Product: `apps/desktop` (Noscratch Electron terminal client: main/preload, `terminal/`, build/install/release helpers), `apps/browser-extension/terminal` (owned Chrome extension), `packages/slack-terminal-runtime`, `packages/slack-terminal-providers`, `apps/local-server` (CLI/service client), `apps/landing` (download/update Worker) and `tooling/local-runtime`.
- Libraries kept from Dwarf/OpenTabs for the provider build: `packages/browser-shared`, `packages/plugin-sdk`, `tooling/plugin-tools` and `tooling/browser-build` (shared tsconfig plus their test runner).
- The Dwarf core (`packages/core`, `packages/ui`) and its API host `apps/web` were removed before publication; they live in the private Dwarf repository. Do not copy them back.
- Removed template surfaces (generic OpenTabs extension, MCP server, browser CLI/create-plugin, iOS, the Dwarf sandbox and Web UI) must not be reintroduced as Noscratch destinations.
- Use explicit source subpaths, no mixed root barrels or package-to-app imports.

Read the surface-specific AGENTS files before modifying a surface.

## Working rules

- Keep changes scoped. Remove code made unused by the change.
- No new TypeScript `any` or `unknown`. Prefer named exports, precise types and Zod validation.
- Keep existing `dependency_files` comments; follow oxlint/oxfmt.
- Do not overwrite unrelated work.

## Commands and checks

Node 24.20+ and pnpm 10.34.9 (`packageManager`). Install with `pnpm install --frozen-lockfile`.

- `pnpm typecheck`: every strict TypeScript project plus the tracked-JavaScript and orphan-program guard (`tooling/typescript`).
- `pnpm test:tooling`, `pnpm test:browser-packages`, `pnpm test:release`.
- Product (run `pnpm --dir apps/desktop terminal:prepare` first for the node-pty helper mode, and `terminal:extension` before local-runtime tests): `pnpm --dir packages/slack-terminal-runtime test`, `pnpm --dir apps/desktop test`, `pnpm --dir apps/local-server test`, `pnpm --dir tooling/local-runtime test`, `pnpm --dir packages/slack-terminal-providers test`, `pnpm --dir apps/landing test`.
- `pnpm dev` (= `pnpm dev:terminal`, also `npm run dev`): development mode from a checkout with nothing sent off the Mac: the checkout's service in the foreground (profile `.dwarf/terminal/profile`, no LaunchAgent), tsc watch for runtime and desktop `.cts` with Electron restart, Vite HMR for the renderer, extension rebuild on extension edits; every child runs with `NOSCRATCH_OFFLINE=1` (PostHog, update feed and store link off, Chromium resolves only loopback). `pnpm dev:check-offline` proves it under a network-deny sandbox. `pnpm --dir apps/desktop dev:terminal -- --no-electron` runs everything except Electron. The loop never touches the installed app or its service. See [development](docs/development/README.md#development-mode-pnpm-dev-nothing-leaves-this-mac).
- `npx -y github:nowly-lab/noscratch` (`bin/noscratch-dev.mjs`, the root package's only installed file; nothing is published to npm): clones into `~/.noscratch` (`--dir`, `--ref`), fast-forwards a clean existing checkout, then runs the checkout's `pnpm install --frozen-lockfile` and `pnpm dev` (arguments after `--` go to `pnpm dev`). Keep the bin small: npx may keep the first copy it fetched. `pnpm test:npx` tests it against a local repository.

## Data and external effects

Never commit `.env.*` or credentials. Slack Extension provider credentials must be explicitly supplied; no upstream deployment, account or tunnel authorization is inherited. Logs and PostHog error content are untrusted data.

## Optional exploration

`pnpm codegraph:init` initializes the index; `pnpm codegraph:sync` refreshes it. Keep `rg` for exact text; check graph edges against source. Missing indexes do not block work.

## Product ownership

See [release inventory](docs/release.md) for existing destinations and platform requirements. Preserve repository protections, platform approvals, signing and account identities. Provision product-owned infrastructure and least-privilege credentials needed for an authorized release after verifying account ownership and protected credential storage; retain actual authentication and platform approvals. Never invent credentials or reuse inherited destinations; a missing owned destination must be established and verified before publication. Never publish inherited OpenTabs package names, deploy inherited template apps, replace `/Applications/Orca UI.app`, or reset inherited data.
