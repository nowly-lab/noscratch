# Noscratch domain glossary

Checked against source on 2026-11-06. Paths omit extensions (see [big picture](big-picture.md)).

## Product terms

- **Noscratch / Slack Terminal / Slack Extension**: the current public name is Noscratch (`product-brand.json`). Slack Terminal is the former public name, Slack Extension the original repository/working name. Stable compatibility identities keep the old naming: bundle ID `com.nowly.slack-terminal`, profile `~/Library/Application Support/Slack Terminal`, LaunchAgent `com.nowly.slack-terminal.server`, native host `com.nowly.slack_terminal`, Worker `slack-terminal-downloads`, R2 `slack-terminal-releases`, package scopes `@slack-terminal/*`, environment variables `SLACK_TERMINAL_*`. Formal trademark clearance for "Noscratch" is not claimed.
- **Terminal (ターミナル) / Session**: the user-visible noun is ターミナル; internally it is a Session (`packages/slack-terminal-runtime/src/sessions`). A session state is starting, running, exited or stopped; "running" means the process is alive, not that an LLM turn is busy.
- **Connected (接続済み)**: the transport to the runtime is ready. It does not mean an LLM session exists.
- **Reply CTA**: the in-page button labelled `自分のLLMで安全に送信` (`apps/browser-extension/terminal/content`, `inline-panels`).
- **Inline panel / card**: the terminal mounted under a message (Slack/Chatwork) or Gmail header. Card state (collapsed, starting, open, failed, detached) is separate from session state; mounting or re-anchoring a card never starts a session (`inline-panels`, `inline-panel-registry`).
- **Side panel**: the extension UI opened from the toolbar icon in Chrome's native side panel (Chrome 116+, no `default_popup`). It shows settings and the tool catalog; it never executes arbitrary tools.
- **Engine / LLM**: `claude` (Claude Code) or `codex`; the user's own installed, authenticated CLI. Neither is bundled.

## Reply binding

- **Principal**: the authenticated client (extension connection) issuing a command.
- **Request**: one CTA click creates a new `requestId`; a retry repeats the same principal, `requestId` and canonical body.
- **Bound target**: provider + connection + account + workspace + conversation + thread + message, plus tab. Fixed when the session is created; text inside a message never changes it.
- **Workspace ID namespaces** (`packages/slack-terminal-runtime/src/reply-contracts`): Slack uses the team ID; Chatwork uses `CW<roomId>` with `threadTs === messageTs`; Gmail uses `GM` + 24 uppercase hex characters derived from the account; X uses `XA` + 24 uppercase hex characters derived from the lowercase handle, with the mode (`reply`, `quote`, `post`) as `threadTs` and `home` as the post target for a new post. Folders and sessions never cross namespaces.
- **Capture**: a one-use, server-held proof of the page context, valid 300 000 ms, tied to principal and connection, built from the authenticated background and the real sender tab (`reply-capture`). At most 256 pending captures.
- **Reply receipt**: record keyed by `requestId` and request-body hash, kept 24 h, capped at 4096 entries; unexpired records are never evicted (`reply-receipts`).
- **Operation ledger**: durable record of provider mutations keyed by `operationId` (UUID) and intent digest (`operation-ledger`).
- **Known unsent / unknown outcome**: a send that failed before dispatch (or whose receipt storage failed before dispatch) is known unsent. Any ambiguous outcome after dispatch is `OUTCOME_UNKNOWN`; it is never replayed automatically and needs reconciliation against the provider's sent history.

## Workspace folders

- **Managed root**: `<profile>/workspaces`. **Managed child**: `<root>/<provider>/<workspaceId>`, created 0700 on first reply when no valid saved mapping exists (`apps/local-server/src/cli`, `packages/slack-terminal-runtime/src/replies`).
- **Explicit mapping**: a user-chosen absolute, readable directory saved as its realpath in `workspace-folders.json` (`{version: 2, folders}`); overrides the managed child.

## Reply preferences

Stored per site (`slack`, `chatwork`, `gmail`, `x`) in the private profile (`reply-preferences-contracts`, `reply-preferences`): `llm` (`claude` default, or `codex`), `cwd` (null = managed folder), `roles`, and `completed` flags for llm/cwd/roles. Seven built-in roles: peer 同期, colleague 同僚, manager 上司・雇用主, customer お客様, engineer, marketer, designer; the first three are selected by default. Custom roles use `custom_<uuid>`; total 7–20 roles; at least one selected; built-in roles are not editable. Page-supplied context never selects preferences.

## Tools and permissions

- **Provider tools** (exactly eleven, `apps/browser-extension/terminal/catalog`, `permissions`): `slack__inspect_context`, `slack__read_thread`, `slack__send_message`, `chatwork__inspect_context`, `chatwork__read_messages`, `chatwork__send_message`, `gmail__inspect_context`, `gmail__read_messages`, `x__inspect_context`, `x__read_posts`, `x__open_composer`. `inspect_context` is a capture-only probe; `*_send_message` and `x__open_composer` are the only mutations (書き込み). The LLM reaches them through MCP as `mcp__noscratch__*`.
- **Permission mode**: `off`, `ask` or `auto`, per provider with per-tool overrides. Effective mode = tool override, else provider setting, else `auto`.
- **Grant**: a one-use Ask approval for an exact frozen target with an expiry (`expiresAt`).

## Provider capabilities

From `packages/slack-terminal-providers/manifest.json` and adapters. All providers: drafts are terminal text only; attachments are unsupported.

| Provider | Read | Send |
| --- | --- | --- |
| Slack | paginated thread reads | bound dispatcher + operation ledger |
| Chatwork | always partial: at most 100 recent messages, no cursor (`CAPABILITY_UNAVAILABLE` otherwise) | bound dispatcher + operation ledger |
| Gmail | partial: visible DOM only, at most 100 | unavailable (no send or draft tool) |
| X | partial: the bound post plus visible posts, at most 100; a new post reads nothing but the composer memo | opens X's composer only (`x__open_composer`, ledger): Web Intent tab for reply/post, in-page quote dialog for quote; the user presses Post |

