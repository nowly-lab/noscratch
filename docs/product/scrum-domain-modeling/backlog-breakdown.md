# Noscratch backlog

Checked on 2026-11-06. This is the product backlog (formerly `docs/slack-extension-backlog.md`). Design, implementation, installation, QA and publication are separate states; "implemented" never implies installed acceptance. Gaps are detailed in [open questions](open-questions.md).

| Item | Scope | State | Remaining |
| --- | --- | --- | --- |
| SE-001 | Independent private clone of Dwarf + implementation skill | Done | — |
| SE-002 | Mac menu bar terminal with paired direct WebSocket | Superseded (pairing/LAN removed; same-Mac Native Messaging bootstrap) | Close as obsolete |
| SE-003 | Terminal embedded in Slack | Superseded by the message-inline terminal and side panel | Close as obsolete |
| SE-004 | Codex/Claude reply drafts with per-workspace folders | Implemented and installed | Full live Slack acceptance (inbox route) |
| SE-005 | Shared local runtime, per-reply sessions, idle sweep | Done for Slack | Live Chatwork/Gmail, inbox→reply, real 1 h idle |
| SE-006 | Independent browser bridge (no OpenTabs dependency) | Implemented | Connected-panel UI QA; repair `verify-independent-build` |
| SE-007 | Eight-tool catalog and self-DM test reply | Done | — |
| SE-008 | External native/Chrome distribution | Release commands and manual Chrome ZIP exist | Signed A→B update, clean-Mac first run, Chrome Web Store item and same-ID update |
| SE-009 | LLM launch, app-required guidance, resumable setup | Implemented and installed | Chrome update and original-failure recheck; live launch plus Slack/Gmail site switching |

## Next candidates (not started)

- Chrome Web Store submission: confirm developer account, upload to obtain item ID/public key, reconcile native allowed origins, demo-data screenshots, dashboard listing/privacy declaration/reviewer instructions; rebuild the package for the current version (the previous draft targeted 0.5.15).
- Friendly Japanese invalid-folder message.
- Decide Gmail send/draft support and attachments.
- X/Instagram providers (requested, not started).
- Terminal-specific isolated development loop (checked main/preload/runtime restart and extension script refresh) that preserves running work.
