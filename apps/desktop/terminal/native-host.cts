// Compatibility entrypoint for older packaging. The host is Electron-free.
// Re-exports the shared runtime module object itself (identity is asserted by tests).
import host = require('@slack-terminal/runtime/native-host');
if (require.main === module && !host.serve(process.stdin, process.stdout, process.argv[2])) process.exitCode = 1;
export = host;
