# Noscratch commands and events

Checked against source on 2026-11-06. Paths omit extensions (see [big picture](big-picture.md)). Page content and provider messages are untrusted input; they never authorize shell execution, sending, or a change of target.

## User and extension events

| Event | Producer | Handler | Effect |
| --- | --- | --- | --- |
| ExtensionInstalled (`reason === 'install'`) | Chrome | `apps/browser-extension/terminal/worker`, `setup` | Opens the owned onboarding tab. Updates do not. |
| ReplyClicked (trusted CTA click) | content script | worker → `setup-state` | Checks connection, setup completion and engine readiness before any capture. |
| SetupIncomplete / EngineUnavailable / ConnectionUnavailable | `setup-state`, `apps/local-server/src/llm-readiness`, `app-presence` | worker | Opens or reuses setup; zero captures or launches; the user must click the CTA again (no auto-resume). |
| SettingsSaved | onboarding / side panel | worker (trusted storage) | Updates per-site preferences; running sessions keep their launch settings. |
| Ready | `setup-state` | worker → runtime `reply-start` | Capture, then start or reuse the exact-target session. |
| Stop | Mac app monitor or extension | runtime | Stops the session; never restarts it automatically. |

## Runtime commands (`packages/slack-terminal-runtime/src/contracts`)

- `reply-start` (`requestId`, `issuedAt`, `captureId`): start or reuse a reply session for the bound target.
- `reply-resume` (background only): returns the existing session or null; never starts anything or replays a prompt.
- `workspace-folder`: show or change the workspace's saved folder (folder picks are serialized).
- `list`, `create`, `stop`: session monitor commands. `create` exists for authenticated extension clients; the Mac app does not create shells.
- Session event `removed` carries reason `idle` or `stopped`.
- Update admission `prepareServiceUpdate` (`service-owner`, `apps/desktop/terminal/native-updates`): `ready`, `BUSY` (active sessions) or `UNSUPPORTED` (legacy service); never forced.
- CLI (`apps/local-server/src/cli`, installed as `<profile>/bin/slack-terminal`): `install`, `doctor`, `start`, `status`, `stop` ([shared local runtime](../../local-runtime.md)). Explicit `stop` writes `<profile>/service-stopped.json`, which suppresses auto-start.

## Provider tool calls

The LLM calls the eight provider tools (see [glossary](domain-glossary.md#tools-and-permissions)) via the MCP gateway (`mcp-gateway`) → browser bridge (`browser-bridge`) → extension (`execute`) → page adapter. A send requires an explicit user instruction in the LLM terminal and an `operationId` UUID. `noscratch__present_replies` was removed and is rejected by the gateway.

## Error codes

| Area | Codes | Source |
| --- | --- | --- |
| Receipts | `REQUEST_CONFLICT` (same `requestId`, different body), `REQUEST_EXPIRED` (`issuedAt` older than 24 h), `INVALID_REQUEST` (`issuedAt` more than 5 min in the future), `SESSION_EXPIRED` (session already removed), `LIMIT` (4096 receipts) | `reply-receipts`, `sessions` |
| Capture | `CAPTURE_EXPIRED`, `CAPTURE_USED`, `CAPTURE_UNAVAILABLE`, `CAPTURE_TIMEOUT` | `reply-capture`, `browser-bridge` |
| Provider dispatch | `NOT_READY`, `TARGET_MISMATCH` (frame `documentId`/URL drift or different intent digest under the same `operationId`), `AUTH_FAILED`, `CAPABILITY_UNAVAILABLE`, `RECEIPT_STORAGE_UNAVAILABLE`, `OUTCOME_UNKNOWN` | `provider-dispatch`, `bound-provider`, `operation-ledger`, extension `execute` |
| Permissions | `PERMISSION_OFF`, `PERMISSION_DENIED`, `PERMISSION_CANCELLED`, `PERMISSION_CHANGED`, `PERMISSION_BUSY`, `APPROVAL_EXPIRED`, `PERMISSION_STORAGE_UNAVAILABLE`; bulk action `permissions:all-auto` | extension `permissions` |
| Protocol | `UPGRADE_REQUIRED` (native requests without `expiresAt`, or protocol ≠ 2), `AUTH_FAILED`, `STOPPED`, `DISCONNECTED` (client epoch changed) | extension `bridge`, runtime `native-host`, `descriptor`, `sessions` |
| Desktop client | `CONNECTION_PENDING` (returned while reconnecting, not thrown through IPC), `CONNECTION_LOST` (transport failure; mutations never replayed) | `apps/desktop/terminal/service-client` |
| Setup/readiness | `SETUP_REQUIRED`; engine states `ready`, `app_required` (`APP_REQUIRED`), `install_required` (`CLAUDE_UNAVAILABLE`/`CODEX_UNAVAILABLE`), `login_required` (`CLAUDE_LOGIN_REQUIRED`/`CODEX_LOGIN_REQUIRED`), `update_required`; `CLAUDE_ISOLATION_UNSUPPORTED` from doctor | `setup-state`, `apps/local-server/src/llm-readiness`, `llm-doctor` |
| Settings/installer | `SETTINGS_INVALID` (corrupt settings; no overwrite), `PROFILE_LOCKED` (settings lock held by a live or unprovable owner) | runtime `settings`, `service-owner`, `tooling/local-runtime/install` |

