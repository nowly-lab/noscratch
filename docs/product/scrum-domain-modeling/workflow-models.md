# Noscratch workflows

Checked against source on 2026-11-06. Paths omit extensions (see [big picture](big-picture.md)). These are source contracts; which ones were observed on installed builds is recorded in [open questions](open-questions.md).

## Reply launch

```mermaid
stateDiagram-v2
  [*] --> Clicked: trusted CTA click
  Clicked --> SetupOpened: not connected / setup incomplete / engine not ready
  SetupOpened --> [*]: zero captures, user clicks again
  Clicked --> Preparing: ready
  Preparing --> Preparing: NOT_READY, observe every 500 ms (max 60 s)
  Preparing --> Failed: 60 s elapsed / other error
  Preparing --> Captured: one-use capture (300 s)
  Captured --> Reused: running session with equal principal, tab and bound target
  Captured --> Started: otherwise
```

1. A fresh install opens the onboarding tab; updates do not (`apps/browser-extension/terminal/setup`, `worker`).
2. On a trusted CTA click the worker checks native readiness and saved setup before any capture. Setup is complete when `completed.llm && completed.roles && (cwd === null || completed.cwd)` and the engine is `ready` (`setup-state`). `app_required` comes from a process check for the Noscratch/Slack Terminal app executable (`apps/local-server/src/app-presence`); a running daemon alone does not count. Incomplete setup opens or reuses the setup tab with zero captures or launches; there is no auto-resume.
3. If a saved Claude path disappears, the same engine is rediscovered; it never switches engines. A missing CLI fails.
4. Read-only preparation (`reply-preparation`, `content`) retries only `NOT_READY`, keeps one request in flight observed every 500 ms, and gives up after 60 s per read. A target or page change cancels it. Mutations are never retried.
5. `reply-start` re-checks account and target against the capture. The runtime (`sessions`) reuses a running, non-failed session only when principal, tab and bound target match exactly, without re-sending the prompt; otherwise it creates a session. Calls are serialized per client epoch; an epoch change gives `DISCONNECTED`.
6. The prompt (`replies`) asks for one candidate per selected role, printed in the terminal under the role heading, forbids sending without an explicit user instruction and forbids automatic resend on `OUTCOME_UNKNOWN`.

Chatwork's current room comes from the browser tab URL (`sender.tab.url`), checked same-origin against the sender document; page-supplied context never overrides it (`inline-panel-registry`). The side panel follows the active tab, disposes old forms and ignores late reads.

Timeouts: native extension read-thread 75 s (`native-host`), other bridge requests 15 s (`bridge`), capture 45 s, terminal connect 15 s (`terminal-connection`), inline view token 60 s (`inline-panel-registry`), update-check throttle 60 s (`update`), bridge dispatch deadline 25 s (`browser-bridge`).

## Workspace folder resolution

A valid saved folder for the workspace is reused. Otherwise the managed child `<profile>/workspaces/<provider>/<workspaceId>` is created (0700), its realpath saved atomically in `workspace-folders.json` (`{version: 2, folders}`), and launch continues. Symlinks, non-directories and paths escaping the root are rejected; an explicit cwd must be an existing absolute readable directory. Corrupt settings give `SETTINGS_INVALID` without overwrite. A folder change applies to the next launch and never restarts a running session (`replies`, `settings`, `reply-preferences`).

## Session lifecycle and idle

```mermaid
stateDiagram-v2
  [*] --> Starting
  Starting --> Running
  Running --> Busy: turn or tool open
  Busy --> Running: turn/tool end
  Running --> Removed: 1 h without counted activity (idle)
  Running --> Removed: explicit stop
  Running --> Exited: process exit
  Exited --> Removed: 1 h later
```

`IDLE_MS = 3 600 000`, swept every 10 s (`activity`). Counted activity: input, interaction, turn start/end, tool start/end. Busy sessions are never reaped; untracked activity reports `unknown` and is never reaped. Codex sessions start untracked until the PTY reports activity; Claude sessions have no activity feed, so a running Claude session is never idle-reaped. Removal never deletes working files. A retry after removal returns `SESSION_EXPIRED`. Terminal interaction notifications are coalesced to at most one per 5 s per pane with a trailing emit (`apps/desktop/terminal/terminal-interaction`).

## Tool permission

Effective mode = tool override, else provider setting, else `auto` (`permissions`). For Ask the target is frozen and a one-use grant expires at `min(native expiresAt − 250 ms, now + 20 s)`. Any policy change revokes waiting grants with `PERMISSION_CHANGED`; cancellations are remembered 30 s (up to 1000). A final recheck runs just before dispatch; after dispatch Off or cancel cannot undo. Pending grants live only in worker memory. Only the owned popup/side panel can change settings, stored in `chrome.storage.local` with trusted-context access; unknown provider/tool keys are rejected.

## Send and receipts

```mermaid
stateDiagram-v2
  [*] --> IntentRecorded: fsync intent (operationId, digest)
  IntentRecorded --> KnownUnsent: failure before dispatch
  IntentRecorded --> Dispatched
  Dispatched --> Succeeded
  Dispatched --> OutcomeUnknown: ambiguous result / interrupted (recovered inflight)
  OutcomeUnknown --> OutcomeUnknown: never replayed
```

The operation ledger (`operation-ledger`) fsyncs intent before the effect; an inflight entry recovered after interruption becomes `OUTCOME_UNKNOWN`. Repeating an `operationId` returns the stored result; a different digest under the same id gives `TARGET_MISMATCH`. Provider execution is pinned to the Chrome frame `documentId` and URL (`execute`). In the extension, receipt storage is delegated from offscreen to the service worker; a failure before dispatch is known unsent, an ambiguous outcome after dispatch stays unknown, and receipt cleanup failure after dispatch must not emit known-unsent (`offscreen`, `worker`, `provider-dispatch`). The readiness transport accepts both the older preferences response and the current one with engine state (`contracts`). Reply receipts (`reply-receipts`) make a same-request retry return the stored response for 24 h.

## Connections

- Browser bridge supervisor (`browser-supervisor`): stopped → starting → ready → backoff → failed/stopped; retries 1/2/4 s, 10 s ready timeout, 2 s stop timeout.
- Extension/terminal bootstrap (`apps/browser-extension/terminal/offscreen`, `apps/desktop/terminal/browser-transport`): `STOPPED`, `UPGRADE_REQUIRED`, `AUTH_FAILED` and unsupported protocol become blocked states without automatic retry; a user reconnect is allowed only from a blocked state and resets backoff; transient failures back off up to 15 s.
- Desktop service client returns `CONNECTION_PENDING` while reconnecting and `CONNECTION_LOST` on transport failure; mutations are never replayed.

## Mac app

- Packaged with `LSUIElement=false` and `setActivationPolicy("regular")`: it shows in Dock and Command-Tab. Closing the window hides it; Quit disconnects without stopping shared sessions (`apps/desktop/package-terminal`, `terminal/desktop`).
- The app is a monitor: it lists and stops sessions; it does not create shells or take reply input (`terminal/App`).
- Fatal startup (`terminal/startup`): a dependency-free top-level catch writes a private 0600 bounded diagnostic log, shows "Noscratchを起動できませんでした" and exits.
- Deferred runtime setup is retried every 30 s while the app is open for `ACTIVE_SESSIONS`, `SERVICE_BUSY`, `SERVICE_RUNNING` and `UNSUPPORTED`; recovery-required and setup errors are not retried (`terminal/native-updates`).
- Native updates require an `/Applications` location and are not auto-installed on ordinary quit; update admission is `ready`/`BUSY`/`UNSUPPORTED` and never forced.
- Bundle migration (`apps/desktop/install-terminal`, `tooling/local-runtime/install`): legacy and new bundles are validated by bundle ID; activation is refused if a bundle is running or duplicates are ambiguous; a failed swap restores the original path.

## Shared runtime install, update and recovery

Summarized from [shared local runtime](../../local-runtime.md), which is authoritative: releases live at `<profile>/runtime/versions/<artifactHash>` with `runtime/current` and stable launchers in `<profile>/bin`. Activation holds the service locks, probes the candidate with a disposable profile, then switches metadata and the pointer; failure restores the prior state. A running service, live startup lock or legacy app session stages the release instead; the installer never kills a process. `runtime-installing.json` blocks launch after an interrupted activation until `--restore` recovery succeeds. LaunchAgent jobs are generated per start with a `--startup-generation` ticket; only owned jobs are unloaded.

## Chrome update

A work gate blocks new work during update. Mutation IDs are persisted in `slackTerminalUncertainMutations` before dispatch and cleared after result transport; reload waits until there are no unresolved receipts and no open panel contexts (`worker`). Uncertain outcomes require manual sent-history reconciliation.

## Release publication

`pnpm release:mac` signs (owned sequential walker, root last; `apps/desktop/release/sign-bundle`), notarizes, uploads immutable versioned files with S3 conditional writes under a remote publish lock, then promotes the stable descriptor and `latest-mac.yml`. A failed upload never changes the feed; the landing page advertises downloads only for a valid descriptor. Chrome ZIPs are versioned and immutable and must not be promoted without the matching native release, because newer extensions depend on newer native APIs. Details: [release operations](../../release.md), [landing](../../../apps/landing/README.md).
