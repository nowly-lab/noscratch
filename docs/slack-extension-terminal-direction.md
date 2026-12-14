# Noscratch terminal direction

This file must stay at this path: `apps/desktop/terminal/desktop` checks for it to recognize a development checkout (and then uses the private `.dwarf/terminal/profile`).

The original SE-002 direction (an Electron menu bar terminal with paired direct WebSocket access and no cloud relay) has been superseded. The current product direction is a shared local runtime with the user's own Claude Code/Codex sessions, started only from the owned Chrome extension beside a Slack, Chatwork or Gmail message, with a Mac app that monitors and stops sessions. See the [product model](product/scrum-domain-modeling/big-picture.md) and [backlog](product/scrum-domain-modeling/backlog-breakdown.md).
