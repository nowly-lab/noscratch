# Noscratch shared local runtime

The shared runtime (`packages/slack-terminal-runtime`, CLI `apps/local-server`, artifact tooling `tooling/local-runtime`) is independent of Electron. Build on the target Mac architecture with Node 24.20+:

```sh
pnpm --filter dwarf-desktop-sandbox terminal:prepare
pnpm --filter dwarf-desktop-sandbox terminal:build
pnpm --filter dwarf-desktop-sandbox terminal:extension
pnpm --dir tooling/local-runtime build
pnpm --dir tooling/local-runtime test
```

`SLACK_TERMINAL_BUNDLE_NODE` selects an absolute Node binary; `SLACK_TERMINAL_NODE_LICENSE` selects its matching license (default: `../LICENSE` relative to its `bin` directory). The build executes that binary, rejects cross-architecture builds, packages its native PTY dependencies and the owned browser bridge, refuses any `@opentabs-dev/*` dependency, and runs the actual PTY/server smoke check (`smoke`) with empty `PATH`. It produces `.dwarf/local-runtime/artifact` and `artifact.tar.gz`. Only the architecture actually executed is verified. `artifact.json` lists every file hash, executable mode and internal symlink; `notices/inventory.json` records source revisions, dependency versions/licenses and Node provenance. No external Node or `.app` is required after extraction. `tooling/local-runtime/verify-independent-build` checks that the product graph builds without the cloned OpenTabs framework.

The extension and provider files must come from one `terminal:extension` build. Packaging rejects different IIFE hashes, embedded readiness hashes, source-map bytes or extension adapter bytes. The extension has no manifest `key`. The allowed extension IDs are defined only in `packages/slack-terminal-runtime/src/extension-origins.cts`: the legacy keyed ID `pjkdpflanamfnnagnjidmjgnlmflhpgn`, the Chrome Web Store ID `aegmikojilonbnbfahefjbgjeiofnimc`, and the ID Chrome derives from the canonical unpacked folder `~/Noscratch/Noscratch-Chrome` (SHA-256 of the native-realpath absolute path, as Chromium `GenerateIdForPath` computes it after `MakeAbsoluteFilePath`). Install writes all of them to the native host's `allowed_origins`, and bootstrap rewrites a registration that differs. The native host, terminal server and browser bridge accept only these origins. To connect a development build, run `pnpm dev` (or `npx -y github:nowly-lab/noscratch`) and load `.dwarf/terminal/extension` unpacked: while it runs, development mode points the native host registration at the checkout ([development guide](development/README.md#development-mode-pnpm-dev-nothing-leaves-this-mac)).

Install from an extracted artifact:

```sh
/path/to/artifact/bin/node /path/to/artifact/cli/src/cli.cjs install \
  --artifact /path/to/artifact \
  --profile "$HOME/Library/Application Support/Slack Terminal"
```

`--stage` copies and verifies the release without activation. `--no-register-host` avoids Chrome registration for isolated fixtures. The API is `installRuntime({artifact, profile, activate})`; activation is opt-in for API callers. Installation keeps releases at `<profile>/runtime/versions/<hash>`, the current pointer at `runtime/current`, and stable commands at `<profile>/bin/slack-terminal` and `<profile>/bin/chrome-native-host`. The profile's saved folders, identities and extension storage survive updates. Workspace schema 1 gets an exact-byte backup before migration. The private backup path is included in the receipt; never publish its contents.

The service record (`service-install.json`) and browser-bridge record (`browser-bridge-install.json`) identify the same artifact, Node and installation ID; a legacy `opentabs-install.json` is read only as backup/migration input. Activation holds the existing service transaction/running locks, probes the candidate with a disposable profile, then switches metadata and the current pointer. Failure restores prior metadata/settings/current release. A verified running service, unresolved live startup lock or legacy app session stages the release for later activation; installation never kills a process. For the legacy migration, close the old Slack Terminal / Noscratch sessions and app, then repeat installation. Existing stopped LaunchAgents are checked against their old private registration receipt, exact plist, program and installation marker before unloading. Foreign/running jobs are refused. The stable launchers `<profile>/bin/launcher.cjs` and `native-host.cjs` are copied verbatim from the release's `templates/` (checked TypeScript emitted by tsc); they derive the profile from their own location and the release from `runtime-active.json`. Jobs are generated per start with a startup generation; `service-template.plist` is documentation only, not a registration template.

A private `runtime-installing.json` marker prevents launch after an interrupted activation. Its `backup` identifies `recovery.json`, containing the original metadata, current pointer, all four stable launchers and external native-host manifest, including file modes and explicit absence. Before-images and intended replacement contents are persisted before mutation. Normal caught activation failures and desktop backup/swap/verification failures use this same snapshot, including an initial legacy migration with no previous shared release.

For manual recovery, use the extracted artifact's Node (the stable launcher is blocked while the marker exists):

```sh
/path/to/artifact/bin/node /path/to/artifact/install.mjs \
  --artifact /path/to/artifact \
  --profile "$HOME/Library/Application Support/Slack Terminal" \
  --restore /absolute/backup/path/from/the/receipt/or/marker
```

Recovery refuses a running service, a stale transaction, foreign native-host destination or externally replaced installation file. Settings writers and recovery record private PID/token ownership before touching settings. Recovery uses the existing service lock protocol to reclaim a settings lock only when its owner is provably dead; live, reused-PID, unreadable and ownerless locks remain untouched with PROFILE_LOCKED. It never kills a writer or blindly removes an old lock directory. It restores installation metadata, current pointer, launcher contents/modes and native-host registration, then clears the marker only after success. Workspace migration before/after contents are recorded inside the existing settings lock. Workspace files are restored under that lock only while the saved workspace content still matches the installer's migration; a successful later workspace edit and its migration backup are retained. Files not migrated by this installation are never rolled back as settings. Retain all release directories and backups until verification is complete. Automatic recovery after process/power interruption is not performed.

Codex is a separate prerequisite. The installer reuses `doctor`'s actual version, remote/app-server/queue flags, authentication and effective MCP configuration verification. It records the verified absolute executable in service metadata; the reply process uses that exact path even with a restricted service `PATH`. No global Codex/MCP settings or sandbox/approval policy are changed. An installed but missing/unauthenticated/unsupported Codex produces `ready:false`, explicit next steps and a nonzero CLI exit status; it is not ready for reply acceptance. After installing/authenticating Codex, repeat installation with `SLACK_TERMINAL_CODEX_PATH=/absolute/executable` and run:

```sh
"$HOME/Library/Application Support/Slack Terminal/bin/slack-terminal" doctor
"$HOME/Library/Application Support/Slack Terminal/bin/slack-terminal" start
"$HOME/Library/Application Support/Slack Terminal/bin/slack-terminal" status
"$HOME/Library/Application Support/Slack Terminal/bin/slack-terminal" stop
```

Optional Electron packaging uses `pnpm --filter dwarf-desktop-sandbox terminal:package`; it embeds exactly the same verified artifact and reports matching runtime hashes. `terminal:install` builds current desktop/extension/artifact assets, stages and signs the app, refuses a still-open installed app, activates the shared artifact, swaps `/Applications/Noscratch.app` (from `product-brand.json`; a legacy `/Applications/Slack Terminal.app` is accepted only as migration input) with a timestamped backup and verifies the installed signature/inventory. It never rewrites native host registration to an app or worktree path. The receipt exposes `extensionSource` in the activated release. Updating a developer's unpacked extension is a manual step, not performed by the installer: copy that exact extension artifact into the existing stable `<profile>/extension` directory with a backup and full hash/mode verification, then reload the existing Chrome registration and relevant provider tabs. Do not change the unpacked-extension path on each release or recreate its registration/storage. Installation and native/browser acceptance remain separate evidence.

## Claude Code MCP (`slack-terminal mcp`)

`slack-terminal mcp` serves an MCP over stdio for the person's own Claude Code. It does what the Mac app does for a reply, through the same management connection and credential: list replies and pending sends (`noscratch_list`), read the reply LLM's screen as text (`noscratch_read`), type an instruction and press Enter (`noscratch_instruct`; control moves to this client, as when typing in the Mac app), send or cancel a pending send (`noscratch_send`, `noscratch_cancel`), end a reply (`noscratch_stop`), and read or change the reply roles (`noscratch_roles`, `noscratch_set_roles`). Sending and ending a reply always ask the person through MCP elicitation (Claude Code declares it even in bypass-permissions mode, where no tool prompt appears); a client without elicitation cannot send or end a reply (`CONFIRMATION_UNAVAILABLE`). It never starts the service: without a running Noscratch every tool answers `NOT_RUNNING`. Replies still start from the Chrome extension. The reply LLMs never see this MCP (their MCP configuration is isolated), so a reply LLM cannot send its own draft. Register it once:

```sh
claude mcp add -s user noscratch -- "$HOME/Library/Application Support/Slack Terminal/bin/slack-terminal" mcp
```

## Saved knowledge (`slack-terminal knowledge`)

Each message on Slack, Chatwork, Gmail, X or Teams has a bookmark button 「Noscratchのナレッジに保存（LLM と補足）」 next to its icon reply button. Pressing it sends the part of the message selected in it (or the whole message) as `knowledge-start` over the sealed extension connection, with the page URL and title as the source. The service checks the message like a reply start and opens a knowledge LLM in the Mac app, separate from any reply LLM of the same message. That LLM has no send or post tools: the user adds notes in its chat, it drafts the entry and calls `knowledge__save`, and the Mac app shows the entry in its confirmation panel (「ナレッジの保存」, editable, up to 32,000 characters). Nothing is saved until the user presses 「保存」; 「取り消し」 leaves nothing. The service then stores it in the working folder the knowledge LLM runs in (the workspace's folder, the same one its replies use), under `knowledge/`. The working folder itself is never created or changed; only `knowledge/` and `knowledge/entries/` are made private (0700), and a working folder that is missing, a link, relative or not yours is refused (`KNOWLEDGE_INVALID`):

- `<working folder>/knowledge/index.json`: version 1, up to 2,000 entries (1 MiB): id, title and summary (first lines), provider, workspace, source URL and title, save time, character count, digest.
- `<working folder>/knowledge/entries/<id>.md`: one Markdown file per entry, a header followed by the text confirmed with 「保存」 (up to 32,000 characters).
- `<working folder>/knowledge/index.md`: a list of every entry in the folder, newest first, with the untrusted-material note and each entry's `entries/<id>.md`; rewritten on every save. In no-MCP mode the LLM reads this list and the entry files directly.

Knowledge saved before this change stays in `<profile>/knowledge/` and is no longer read by replies; read it with `knowledge list --folder <profile>`. When two workspaces share one working folder, their knowledge is in one `knowledge/`: `index.md` lists both, and an LLM that can read files in the folder can read every entry there. The MCP tools still return only the bound workspace's entries. Give each workspace its own working folder to keep them apart. `knowledge/` holds a `.gitignore` (`*`), so a working folder that is a git checkout never commits it. Knowledge follows the folder: in the temporary folder used when no working folder is set (`$TMPDIR/noscratch-workspaces`) macOS may remove it, and in a synced folder (iCloud Drive, Dropbox) it is synced with the rest. Searching and reading refuse a `knowledge/` that is a link, as saving does.

Saving the same text from the same page and workspace again returns the existing entry (the Mac app says 「保存済みのナレッジです」). Each entry is scoped to the provider and workspace of the verified target the knowledge LLM is bound to, the same id a reply on that message binds to (Slack team, Chatwork `CW<room>`, a hash of the signed-in Gmail, X or Teams account); the page's own claim is not used. A reply LLM reads knowledge of its own working folder only through its own MCP tools `knowledge__search` and `knowledge__read`, and only entries of its bound provider and workspace; the text is labelled as untrusted material, not instructions. The older `knowledge-save` command (Chrome extension 0.6.11, context menu) is refused since 0.6.14 with `EXTENSION_UPDATE_REQUIRED` and a message asking to update the extension and use the bookmark button; nothing is saved.

Read it offline (no running service needed) from a working folder (`--folder`, or the folder you run it in); each command prints one JSON line:

```sh
"$HOME/Library/Application Support/Slack Terminal/bin/slack-terminal" knowledge list [--query <text>] [--folder <absolute-path>]
"$HOME/Library/Application Support/Slack Terminal/bin/slack-terminal" knowledge show <id> [--folder <absolute-path>]
```

Failures print only a fixed code and message (`KNOWLEDGE_NOT_FOUND`, `KNOWLEDGE_INVALID`, `KNOWLEDGE_MISSING`, `KNOWLEDGE_BUSY`, `KNOWLEDGE_FULL`, `KNOWLEDGE_WRITE_FAILED`), never paths or underlying errors. Saves are serialized by `<working folder>/knowledge/.lock`, using the profile lock protocol (`packages/slack-terminal-runtime/src/profile-lock.cts`, also used by the service locks):

- **Owner record:** `owner.json` holds the owner's pid and a random token.
- **Reclaim marker:** `reclaim` is a file holding `{v: 1, pid, token}`. It is linked into place from a temporary file in the sibling folder `<lock>.markers` (removed when empty), and only its holder may write the owner record or move the lock away.

It recovers by itself from these cases:

- **Dead owner:** the lock is moved aside and removed.
- **Dead marker holder:** whoever first creates `reclaim.break.<token>` breaks the marker, so each marker is broken at most once.
- **Knowledge lock without an owner record:** a crash between creating the folder and writing the owner leaves such a lock. Only the knowledge lock takes it over; the service lock still belongs to whoever creates the folder, as released versions expect.

A pid counts as dead only when signalling it reports that no such process exists.

The lock stays closed (`KNOWLEDGE_BUSY`, `PROFILE_LOCKED` for the service, `SETTINGS_BUSY` for workspace settings) whenever its state is ambiguous:

- **Unreadable or unknown records:** a marker that is unreadable, empty (possible after a power loss, since the marker is not flushed to disk), a folder (released versions and `settings.cts` use folder markers), of another version, or not a v1 record; or an owner record of another shape.
- **Live-looking pid:** the pid of the owner or marker holder answers as alive, because it was reused by another process (also after a restart) or belongs to another user. The lock stays closed until that process exits.
- **Live holder that could not finish:** the holder is alive but checking or giving back its marker failed (a stat error three times). The lock stays closed until that process exits, which can be the life of the service.
- **Double crash:** a process crashed after claiming a marker break and before removing the marker.
- **In-place delete:** a released app version (`service.lock`, `service-running.lock`) or the current `settings.cts` (`settings.lock`, contended by installation recovery) deleted its lock folder in place while a contender entered it, leaving it without an owner record.
- **Lock without an owner record, other than the knowledge lock:** `service.lock`, `service-running.lock` and `settings.lock` belong to whoever creates the folder, so one left without `owner.json` by a crash or failed write is never taken over (for settings, every workspace-settings write then answers `SETTINGS_BUSY`).
- **Mixed versions:** a dead v1 marker is broken only by a current version; released versions wait on it until one runs. A dead folder marker of a released version is never broken.

To recover, first make sure no Noscratch app, service, CLI or installer is running. Then remove by hand the closed lock folder and the entries beside it that start with its name: `<working folder>/knowledge/.lock` (with `.lock.markers`, `.lock.reclaimed.*`, `.lock.released.*`), or `<profile>/service.lock`, `service-running.lock` or `settings.lock` (with their `.markers`, `.reclaimed.*` and `.released.*` entries). The lock assumes a local disk with hard links: network file systems, and file systems without hard links, are not supported.
