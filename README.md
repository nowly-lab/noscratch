# Noscratch

Product repository `nowly-lab/noscratch`. Noscratch opens the user's own Claude Code or Codex terminal directly beside a Slack, Chatwork, Gmail, X or personal Teams (teams.live.com) message in Chrome, drafts reply candidates there and sends only on an explicit instruction in that session and the user's 送信 in the Mac app (Gmail replies go to everyone through Gmail's own Reply all). It consists of a Mac terminal client (`Noscratch.app` in `/Applications`, or `~/Applications` when installed with Homebrew), an owned Chrome extension, a shared local runtime and a download/update site at https://noscratch.nowly.co.jp.

The repository was bootstrapped from the Dwarf template. A few browser-build libraries from it are kept (`packages/browser-shared`, `packages/plugin-sdk`, `tooling/plugin-tools`, `tooling/browser-build`); the Dwarf core and its API host, the template Web UI, iOS app, generic OpenTabs extension/MCP server and Dwarf sandbox were removed.

## Development

Start development mode on a Mac (macOS, Node 24.20+, git) without cloning by hand:

```sh
npx -y github:nowly-lab/noscratch                  # clones into ~/.noscratch, installs, runs pnpm dev
npx -y github:nowly-lab/noscratch -- --no-electron # arguments after -- go to pnpm dev
npx -y github:nowly-lab/noscratch -- --no-mcp      # reply LLMs get no MCP server and no hooks
```

`--no-mcp` is for an account where Claude Code's hooks and MCP are not allowed: the reply and knowledge LLMs (Claude Code and Codex) start with no MCP server and hooks off, and write the reply or knowledge text to a file instead; it still waits in the Mac app until you press 「送信」 or 「保存」 ([details](docs/development/README.md#no-mcp-mode---no-mcp)).

`--dir <path>` and `--ref <branch>` choose the folder and branch (an existing checkout must already be on that branch); run it again to fast-forward a clean checkout. `--repo <url>` clones another URL, such as a fork. While it runs, the Chrome extension connects to it: load `~/.noscratch/.dwarf/terminal/extension` once in chrome://extensions with Load unpacked (⌘⇧. shows hidden folders). Ctrl-C gives Chrome's connection back; do not run the installed app at the same time. Development mode sends nothing off the Mac ([details](docs/development/README.md#development-mode-pnpm-dev-nothing-leaves-this-mac)).

Read [AGENTS.md](AGENTS.md), the [product model](docs/product/scrum-domain-modeling/big-picture.md) and the [development guide](docs/development/README.md). Node 24.20+ and pnpm 10.34.9; install with `pnpm install --frozen-lockfile`.

- `pnpm typecheck`: strict TypeScript projects and tracked-JavaScript guard.
- Product package tests are listed in [AGENTS.md](AGENTS.md).

Operations: [shared local runtime](docs/local-runtime.md), [release](docs/release.md), [Mac signing](apps/desktop/release/README.md), [landing](apps/landing/README.md).

Dependencies, environment credentials, local databases and `.dwarf` runtime state are not tracked.

## License

No license is granted: all rights reserved by nowly, Inc. The source is public so it can be read and run in development mode with `npx -y github:nowly-lab/noscratch`; redistribution and distribution of modified versions are not permitted. Third-party code keeps its own license (MIT notices in `apps/desktop/terminal/ORCA-LICENSE.txt`, `packages/slack-terminal-runtime/ORCA-LICENSE.txt`, `packages/slack-terminal-providers/THIRD_PARTY_LICENSES.txt`, `tooling/browser-build/LICENSE` and `tooling/local-runtime/notices/`).
