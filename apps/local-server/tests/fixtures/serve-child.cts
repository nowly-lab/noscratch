// Child process: foreground `serve` with fake children. argv: <profile>
import { runCli } from "../../src/cli.cjs";
import { fakePty } from "./fake-pty.cjs";
const profile = process.argv[2];
if (profile === undefined) throw Error("profile argument required");
runCli(["serve", "--profile", profile], { spawnPty: fakePty, spawnReply: fakePty }).then((code) => {
  process.exitCode = code;
});
