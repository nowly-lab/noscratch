# Development

Node applications use **Node 24.20+ and pnpm 10.34.9** (`packageManager`), one root workspace (`pnpm-workspace.yaml`) and one lockfile. Install with `pnpm install --frozen-lockfile` inside the worktree; keep the store and generated runtime under this worktree and do not link dependencies from another checkout.

| Directory | Owner |
| --- | --- |
| `apps/desktop` | Noscratch Electron terminal client: main/preload, `terminal/`, build/package/install/release helpers (package name `dwarf-desktop-sandbox` is a retained internal identifier) |
| `apps/browser-extension/terminal` | Owned Chrome extension (worker, offscreen, popup/onboarding, content scripts) |
| `packages/slack-terminal-runtime` | Shared local runtime: sessions, PTY/Codex/Claude, settings, receipts, protocol, browser bridge |
| `packages/slack-terminal-providers` | Slack/Chatwork/Gmail page adapters and tool catalog |
| `apps/local-server` | CLI and service client for the shared runtime |
| `apps/landing` | Download/privacy/update Worker |
| `tooling/local-runtime` | Runtime artifact build, installer and acceptance fixture |
| `packages/browser-shared`, `packages/plugin-sdk`, `tooling/plugin-tools`, `tooling/browser-build` | Libraries kept from Dwarf/OpenTabs for the provider build |
| `tooling/typescript` | Repository checks |

Owned JavaScript is checked strict TypeScript: Node `.cts` sources emit in place to gitignored `.cjs` through `tooling/typescript/emit.mts` (which first removes emitted files whose source was renamed or deleted), tooling `.mts` runs directly on Node 24, classic content scripts are `.ts` bundled to import-free IIFEs, and `pnpm typecheck` runs every strict project plus the tracked-JavaScript and orphan-program guard (`tooling/typescript`). The JS allowlist is empty; build and test scripts compile before running, so a clean checkout needs no prebuilt output.

## Terminal client loop

```sh
pnpm --dir apps/desktop terminal:prepare    # worktree-owned PTY helper
pnpm --dir apps/desktop terminal:build      # typecheck + production-style build to .dwarf/terminal/build
pnpm --dir apps/desktop terminal:extension  # extension build to .dwarf/terminal/extension
pnpm --dir apps/desktop terminal:start      # launch the packaged bundle under .dwarf/terminal
```

A development checkout uses the private profile `.dwarf/terminal/profile`; it is detected by the presence of `docs/slack-extension-terminal-direction.md` (`apps/desktop/terminal/desktop`).

### Development mode: `pnpm dev` (nothing leaves this Mac)

```sh
pnpm install --frozen-lockfile
pnpm dev                 # or: npm run dev
pnpm dev:check-offline   # proves the mode sends nothing (macOS; run pnpm dev once first)
```

Without a checkout, one command does the same from GitHub:

```sh
npx -y github:nowly-lab/noscratch [--dir <path>] [--ref <branch>] [--repo <git url or path>] [-- <pnpm dev args>]
```

`bin/noscratch-dev.mjs` (the root package's only installed file; the package stays private and is not on the npm registry) checks macOS, Node 24.20+ and git, clones the repository into `~/.noscratch` wherever npx runs (shallow; `--dir`, `--ref`; an empty folder counts as missing; over https, or ssh when https is refused; `--repo` for a fork), fast-forwards an existing clean checkout of it (if that fails, for example after a force-push, it starts the checkout as it is), keeps one with local changes as it is, refuses a checkout on another branch than `--ref` and any other folder, then runs the checkout's `packageManager` pnpm: `install --frozen-lockfile`, then `dev` with the arguments after `--`. npx may keep the first copy of the bin it fetched, so the bin holds no development behavior: everything after the clone comes from the checkout. The clone, the package install and pnpm itself come from GitHub and the npm registry; everything `pnpm dev` starts stays offline as below. `pnpm test:npx` runs the launcher against a local repository with a fake `npx`.

`pnpm dev` (the same loop as `pnpm dev:terminal`, `apps/desktop/dev-terminal.mts`) runs Noscratch from this checkout in development mode with one command, like Orca's `pnpm dev`:

- builds the runtime, desktop and local-server sources, prepares the worktree-owned PTY helper and builds the extension to `.dwarf/terminal/extension`;
- starts the checkout's local service detached (`local-server serve --profile .dwarf/terminal/profile`, loopback only, output in `.dwarf/terminal/profile/logs/dev-service.log`). The installed app, its stable profile `~/Library/Application Support/Slack Terminal` and its service are never touched. A service for the checkout profile that this loop did not start (for example a LaunchAgent from the older loop) may not be offline, so the loop stops it first; in offline mode the app itself never starts a service (no LaunchAgent) and asks you to restart `pnpm dev` instead. Starting clears a stop marker and a start record the Chrome native host cancelled while no service ran (`apps/desktop/dev-service.mts`; otherwise the service stops with `START_CANCELLED`). The service reports the checkout's product version as its runtime version (`NOSCRATCH_DEV_RUNTIME_VERSION`, used by `readInstalledVersions` only offline and for a profile without install records), so the extension built from the same checkout starts replies; the app records the product version, not Electron's, as the app version. When the service exits (the app's 「サーバーを停止」), the loop ends: run `pnpm dev` again. Stopping the loop (Ctrl-C, closing the terminal, ending `npx`) while the service holds any reply leaves the service, its reply LLMs and Chrome's registration running, the way the installed service outlives the app; the next `pnpm dev` reuses it when the service sources (`.cts`/`.mts` under `apps/local-server/src` and `packages/slack-terminal-runtime/src`) are unchanged (`.dwarf/terminal/profile/dev-service.json`), so the replies show again. Changed sources restart it; its replies are saved in `.dwarf/terminal/profile/reply-sessions.json` and the new service resumes each one in the same LLM conversation (Claude Code `--resume`, Codex `codex resume`). With no reply, stopping the loop stops the service as well. `pnpm dev:check-offline` always stops it;
- serves the renderer from Vite on `127.0.0.1` with React fast refresh (Electron loads it through the checkout-only, loopback-validated `NOSCRATCH_DEV_RENDERER_URL`; desktop and runtime helpers that the renderer imports as `.cjs` are served from their `.cts` sources);
- compiles runtime and desktop `.cts` with `tsc --watch`, reassembles `.dwarf/terminal/dev-build` and restarts only its own Electron child after each clean compile. The service keeps running across those restarts; restart `pnpm dev` to run runtime or local-server changes in it;
- rebuilds the extension on extension edits, and connects Chrome to this checkout (`apps/desktop/dev-native-host.mts`): Chrome has one native messaging registration per Mac (`~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.nowly.slack_terminal.json`), and while the loop runs it points at `.dwarf/terminal/profile/bin/chrome-native-host`, an offline launcher of this checkout's native host. The service runs this checkout's own browser bridge (`apps/local-server/src/browser-provider.cts`, only with `NOSCRATCH_DEV_BROWSER_BRIDGE=1` and `NOSCRATCH_OFFLINE=1`, outside the packaged app and for a profile without install records). Load `.dwarf/terminal/extension` once with chrome://extensions → Load unpacked (⌘⇧. shows the hidden `~/.noscratch` in the file dialog); the service allows it within about 10 seconds. Ctrl-C, closing the terminal or any other exit of the loop gives the registration back: a registration this loop replaced (the installed app's) is restored, otherwise it is removed; one another app took over meanwhile is left alone. Several checkouts may run at once: the last to start holds the registration, and the installed app's comes back when the holder stops; a checkout that started earlier then has no extension connection until it is restarted. Do not run the installed app at the same time: both claim the one registration. `pnpm dev:check-offline` leaves the registration alone.

`--no-electron` (`pnpm --dir apps/desktop dev:terminal -- --no-electron`) runs everything except Electron. Ctrl-C stops every child it started, except a service that holds replies (above).

### No-MCP mode (`--no-mcp`)

`npx -y github:nowly-lab/noscratch -- --no-mcp` (or `pnpm dev -- --no-mcp`) is for an account where Claude Code's hooks and MCP are not allowed. The loop gives the service `NOSCRATCH_NO_MCP=1` (`apps/desktop/dev-service.mts` `devToolMode`), and the service starts every reply and knowledge LLM without MCP (`packages/slack-terminal-runtime/src/tool-mode.cts`):

- **Claude Code:** `--strict-mcp-config` with no `--mcp-config`, `disableAllHooks`, `--setting-sources ''`, `--tools Read,Glob,Grep,Write`, `--add-dir <outbox>`, `--allowedTools` with `Edit(//<outbox>/send.md)`, `Edit(//<outbox>/attachments.txt)` and `Edit(//<outbox>/knowledge.md)` only, and `--permission-mode dontAsk`, so it can write those three files and nothing else (`claude-process.cts`). A profile path with `,` `(` `)` `*` `?` `[` `]` `{` `}` or `\` would change those rules, so a reply refuses to start there (`OUTBOX_PATH_UNSUPPORTED`).
- **Codex:** every inherited MCP server is turned off and none is added; `features.hooks`, `features.apps` and `features.plugins` are off, and the app server's resolved config must report no MCP server before the reply starts (`codex-config.cts` `createCodexNoMcpConfig`, `assertCodexNoMcp`). Codex keeps its `danger-full-access` shell, as in MCP mode. A Codex older than one of these `features.*` keys rejects the key; the key is then left out, since that Codex has no such feature.
- **Outbox:** each reply has `.dwarf/terminal/profile/outbox/<session id>/` (0700). The LLM writes `send.md` (the final text; Slack attachments first in `attachments.txt`, one path per line) or, from a bookmark, `knowledge.md`. The service reads each file once it stops changing, removes it, checks it the same way as the MCP tools (`llm-offer.cts` `offerLlmCall`) and puts it in the Mac app's send or save panel; the outcome goes to `result.json` (removed as soon as a new file appears, so the LLM never reads the outcome of its previous one), which the LLM reads to tell you. Saved knowledge is read from the working folder's `knowledge/index.md` and `knowledge/entries/`, not from the outbox. The outbox is removed with its reply (`outbox.cts`).
- In this mode the LLM cannot read more of the conversation than the reply started with.

- **When the file cannot be written** (a denied tool, a company rule): the LLM shows the text in one code block and, in another, a fixed command to paste into your own terminal (zsh or bash on the Mac). The command sets `$noscratch_dir`, defines `noscratch_put` and ends with `noscratch_put send.md`: it waits until the clipboard changes from what it held when you pasted (the command itself) and you press Enter, then writes `LC_ALL=en_US.UTF-8 pbpaste` into the file (without that locale `pbpaste` gives Shift_JIS). So: run it, copy the text, press Enter, then tell the LLM, which reads `result.json` as usual. With Slack attachments, the `noscratch_put attachments.txt` command (one path per line) goes first.
  - Nothing the LLM wrote is ever run by the shell, so text quoted from a message cannot become a command; a prompt-injected LLM could still show a different command, which you see before running it.
  - The lines come from Noscratch (`replies.cts` `pasteCommand`, `outbox.cts` `outboxShellLines` / `fillOutboxPrompt`): every line is ASCII (bash 3.2's line editor misreads pasted non-ASCII without a UTF-8 locale; a non-ASCII path is written as `$'\ooo'` bytes), short enough not to wrap in the 100-column reply terminal, and only the last line reads input, so a shell without bracketed paste cannot feed it the lines that follow. `>|` also works with zsh `noclobber`. Checked in interactive bash 3.2 and zsh, raw and bracketed paste, with an extra blank line.
  - The service drops the copy's indent, blank lines around the text and trailing spaces (`normalizeOutboxText`); a line the terminal wrapped stays split, so check the text in the panel before 送信.

The mode is part of the service's record (`dev-service.json`) and of each saved reply (`reply-sessions.json`): running `npx` again with or without `--no-mcp` restarts a service started in the other mode, and its replies end (a reply resumes only in the mode it started in). After resuming, the service removes every outbox folder no running reply owns. The service reads `NOSCRATCH_NO_MCP` in any build, but only the development loop sets it, so the installed app keeps MCP.

Every Codex reply, in either mode, runs with `features.hooks=false`: Noscratch uses no hooks.

**Offline.** Every child runs with `NOSCRATCH_OFFLINE=1` and without `NOSCRATCH_POSTHOG_TOKEN`, whatever the developer's shell holds. In that mode:

| Outbound path the product owns | In development mode |
| --- | --- |
| PostHog error reporting (`packages/slack-terminal-runtime/src/observability.cts`; token from the environment, the profile's `observability.json` or the artifact's) | off: `createObservability` ignores every token and never calls `fetch`; fatal handlers are not installed |
| Auto-update feed (electron-updater, `noscratch.nowly.co.jp/releases`) | off: `createNativeUpdates` never loads the updater, whatever `release-config.json` says |
| Chrome Web Store link | off: no store URL |
| Anything an Electron window loads | Chromium resolves no host but `127.0.0.1` / `localhost` (`host-resolver-rules`) |

There is no switch to turn reporting back on in development mode.

Still outbound, because the person drives it: the Slack, Chatwork, Gmail, X and Teams pages the extension runs in (and the APIs those pages call), the Claude Code or Codex CLI the person starts for a reply (Anthropic / OpenAI and those CLIs' own telemetry), and setup downloads (`pnpm install` from the npm registry; Electron downloads its own binary the first time it starts).

**Proof.** `pnpm dev:check-offline` (`apps/desktop/check-offline.mts`) runs this same loop inside macOS `sandbox-exec` with every outbound connection except loopback denied, from a shell that holds a PostHog token on purpose. A Node `--require` probe in every Node process (service, Electron main, compilers, Vite) records its environment and every non-loopback connect or DNS lookup, and Chromium writes its network log. After the service and the window come up it watches 20 s more (past the 10 s release update check). It passes only when every process ran offline without the token and neither log holds a non-loopback attempt. Chromium's own process sandbox cannot nest inside `sandbox-exec`, so in this check only Electron starts with `--no-sandbox`. Limits: native child processes (the PTY helper, shells) are blocked by the sandbox but not recorded, and macOS resolves host names through mDNSResponder, which the sandbox rule does not cover, so the check proves that no connection leaves, while a DNS lookup by a native child would go unnoticed.

`terminal:install` is a local installation (see [shared local runtime](../local-runtime.md)); it is not public distribution ([release operations](../release.md)).

Landing: `pnpm --dir apps/landing dev` serves Vite at `127.0.0.1:4186`.

## Verification

- `pnpm typecheck`, `pnpm test:tooling`, `pnpm test:release`.
- Run `pnpm --dir apps/desktop terminal:prepare` once per install before the desktop tests: it gives the worktree-owned node-pty `spawn-helper` its executable mode, without which the real-PTY test fails. The local-runtime tests also need `pnpm --dir apps/desktop terminal:extension` output.
- Product: `pnpm --dir packages/slack-terminal-runtime test`, `pnpm --dir apps/desktop test`, `pnpm --dir apps/local-server test`, `pnpm --dir tooling/local-runtime test`, `pnpm --dir packages/slack-terminal-providers test`, `pnpm --dir apps/landing test`.
- Libraries: `pnpm test:browser-packages`, `pnpm --filter @dwarf/browser-build type-check`.
- Installed UI, IME, browser reload and provider pages require actual runtime observation in addition to tests; see [open questions](../product/scrum-domain-modeling/open-questions.md).
