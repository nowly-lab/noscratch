# Noscratch open questions and verification gaps

Checked on 2026-11-06. Items here are either never observed on installed builds, unresolved decisions, or claims from retired reports that could not be confirmed in current source. Passing package tests or a historical receipt does not close them. Raw historical evidence (`docs/verification`, `docs/qa`) is in the private `nowly-lab/noscratch-internal`.

## Native and browser acceptance never established

- Slack activity-inbox notification → reply → draft. Only same-workspace Threads root/child replies were observed.
- Live Chatwork and Gmail reply acceptance, including Chatwork launch after an SPA room change (fixture-only) and live Slack/Gmail site switching.
- Live Chatwork send; real sends from the embedded terminal input in general. Ambiguous-mutation and alternate-account cases are covered only synthetically.
- A real elapsed 1 h idle sweep; darwin x64; power-loss durability; recovery after a whole-service restart; automatic recovery after interrupted activation (not implemented; manual `--restore` only).
- Visual PTY input echo on the current artifact; trusted IME composition inside the installed inline terminal (a separate native fixture delivered finalized Japanese text through xterm and a real PTY; Japanese paste is not IME coverage).
- Inline terminal matrix: account switch, row recycling after scroll, browser restart, narrow/light/dark themes, copy/wheel matrix, reload output hydration, host geometry in Slack/Chatwork.
- Installed Chrome: loading/reloading the manual ZIP, side panel, Ask-approval UI and real paired tool execution, connected-panel QA after SE-006, same-ID version update. Chrome policy blocks automated `chrome://extensions` control, so this needs a manual user step.
- Signed native A→B Squirrel update (including 0.5.0→0.5.1 rename migration), clean-Mac first run and success on another physical Mac.
- Privacy page checked on screen at the public URL after the latest release.
- Under browser automation the embedded frame can appear blank because the automation guard sets `srcdoc=""`; this must not be bypassed and is not a product defect, but it limits automated UI evidence.

## Product decisions open

- Permission default: code falls back to `auto` (`apps/browser-extension/terminal/permissions`); an earlier design said default Off. Confirm Auto (which allows Slack/Chatwork sends after an explicit user instruction) is the intended default before store submission.
- MCP `tools/list_changed` early-notice race (pre-existing, same on the base revision): the gateway (`packages/slack-terminal-runtime/src/mcp-gateway`) sends list-changed notices on the client's standalone SSE stream, which the MCP SDK client opens asynchronously after `initialize`; a notice sent before that stream exists is dropped because no event store/resumability is configured. Clients re-list tools on use, so the impact is a stale tool list until then. The runtime composition test now waits for the stream (`tests/browser-supervisor`). Decide whether the gateway should buffer or replay notices (event store) or rely on re-listing.
- Codex and Claude are not bundled: how they are provided, updated and authenticated for broader distribution is undecided.
- Gmail send/draft: no product tool exists; whether and how to add one is undecided. Attachments are unsupported for all providers; the Slack upload API lacks `thread_ts` and must never stand in for a thread attachment.
- Chrome Web Store: item ID `aegmikojilonbnbfahefjbgjeiofnimc` assigned 2026-11-09 and set as `CHROME_WEB_STORE_EXTENSION_ID` in `packages/slack-terminal-runtime/src/extension-origins.cts` (Mac 0.5.23 rewrites the native host `allowed_origins`). Still open: review submission, store publication and a connection check with the store-installed extension.
- Keyless unpacked ZIP: the runtime allows only the ID derived from `~/Noscratch/Noscratch-Chrome`, resolved through the native realpath like Chrome, so symlinks and on-disk letter case are handled. The native-host registration is recomputed at each app launch (bootstrap), so if the folder is first created through a symlink or with different case, the app must relaunch once. A ZIP loaded from any other folder does not connect, and nothing in the product tells the user why. Decide whether to add a registration path, such as a Mac app setting, or keep the fixed folder. Users updating in place from a keyed build (0.5.19 or earlier) get a new ID: they must remove the old extension and load it again from the canonical folder, which resets extension-local storage. Decide when to drop the legacy ID `pjkdpflanamfnnagnjidmjgnlmflhpgn` from the allowed list. Each development worktree's `.dwarf/terminal/extension` has its own ID and connects only after it is copied to the canonical folder. Drafts: [listing](../../distribution/chrome-web-store/listing-ja.md); review notes are in the private `nowly-lab/noscratch-internal`.
- The extension manifest still requests `http://127.0.0.1/*` host permission (`apps/desktop/build-terminal-extension`); no HTTP fetch requiring it was found. Decide before store submission.
- Formal trademark clearance for "Noscratch" is not done.
- PostHog project retention period is not stated in the privacy policy and was not verified. The shared PostHog project (707086) must keep client IP discarding (`anonymize_ips`) enabled.
- Invalid folder errors surface raw `ENOENT` instead of friendly Japanese text.
- `apps/desktop` keeps the package name `dwarf-desktop-sandbox` although sandbox mode is retired.

## Unverified or to be re-checked

- `tooling/local-runtime/verify-independent-build` now copies `product-brand.json` and calls the TypeScript build scripts, but it has only been typechecked, not run; its historical receipts are not a fresh pass.
- Signed releases rely on the historical Developer ID (nowly, Inc., team `3HFZ2J38BU`) and notary profile `slack-terminal-notary`; current keychain access was not verified.
- Missing dedicated tests for conflicting and orphan Chrome ZIP publication.
- The 2026-11-03 readiness/receipt fix referenced temporary evidence (`/private/tmp/noscratch-final-install-ime-report.md`, `/private/tmp/noscratch-ime-native-pty-report.md`); whether it was preserved is unknown.
