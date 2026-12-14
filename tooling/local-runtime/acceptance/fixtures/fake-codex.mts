// Deterministic fake Codex run in the acceptance PTY by the release's bundled Node.
import readline from 'node:readline';
console.log('FAKE CODEX — deterministic acceptance fixture; no model or external send');
console.log('1. Problem: what should we check?\r\n2. Gratitude: thank you (recommended).\r\n3. Marketing: clarify the outcome.\r\n4. Control: take one next action.\r\nFixture ready >');
readline.createInterface({ input: process.stdin }).on('line', line => console.log('FIXTURE ECHO: ' + line));
