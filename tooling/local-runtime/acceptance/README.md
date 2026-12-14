# Isolated first-use browser acceptance

Run from repository root on macOS with built `.dwarf/local-runtime/artifact` and installed Brave. This uses a fresh private directory, the packaged extension/content scripts/panel, framed native host and encrypted runtime WebSocket. Provider SDK responses and Codex PTYs are deterministic fakes. It does not use personal OpenTabs or Electron. It stages the exact artifact; default launchctl activation is covered separately by installed acceptance.

```sh
TASK9_CONTROL_DELAY_MS=800 node tooling/local-runtime/acceptance/browser-fixture.mts .dwarf/task9-browser-unique
```

Keep that handle alive. Read its `config.json`, then launch `/Applications/Brave Browser.app/Contents/MacOS/Brave Browser` with the exact `chromeArgs` array, using `execFile`/`spawn` (not shell concatenation). Use a new unique root each run. The only extension change is the fixture-specific native-host name. The script registers that unique host name in Brave and Chrome native-host lookup directories; it refuses to overwrite a different manifest. Neither the production native host nor shared profile is changed. Local fake HTTPS domains are mapped only inside this isolated browser process; the certificate SPKI exception is process-local. No system trust or TCC settings change.

Follow `scenarios.json` using actual Computer Use. Verify app/window/URL/focus before typing. All pages are visibly labeled FAKE. The first Slack click starts the actual runtime through native framing/bootstrap, creates `<profile>/workspaces/slack/<workspace-id>`, saves that canonical path and opens a session without directory entry. Repeat the same Slack click to verify a distinct session reusing the saved directory. Chatwork/Gmail receive separate provider/workspace children. Use the optional “既定フォルダーを変更” control only when explicitly testing an override.

For the race, use a real wheel gesture over the terminal then click neutral page background within120ms, while the fixture delays the control response800ms. After it settles, reopen with `>_ Terminal`. Focus the terminal, type `TASK9_REOPEN_OK` and Return. On baseline2e7c68f this produces JSON resize(null,null), strict INVALID_REQUEST and the red banner. On1ed85e7 it retains earlier output and displays the echo, with no invalid command.

Capture screenshots plus AX text for all scenario steps; copy sanitized `/status` (sessions/events), firstUse and artifactHash to an observation receipt. Do not copy profile/native tokens. `verify-observed.mts [evidence-directory]` checks persisted evidence consistency; it does not simulate or replace UI observations.

Cleanup: close only the isolated browser PID/profile, stop the harness with SIGTERM, and remove only the unique manifest paths whose parsed name/path still match that run's config. Keep private runtime/profile files if needed for investigation. Production Chrome and native host are unrelated.

Historical recorded run before managed defaults: `docs/verification/local-runtime/first-use` in the private `nowly-lab/noscratch-internal` (pass its path to `verify-observed.mts`). Its directory-entry screenshots and `DIRECTORY_REQUIRED` receipts remain immutable evidence for the previous behavior, not current acceptance. All four first-use existence flags were false. Brave initially required the Chrome native-host lookup directory in addition to its own; corrected before successful bootstrap. Gmail's duplicated directory entry was rejected then corrected through AX set-value. The RED race screenshot and wire commands remain retained.
