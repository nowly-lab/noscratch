// Child process: an independent `start` client whose launch agent serves in-process.
// argv: <profile> <spawn-marker-file>
import * as fs from "node:fs";
import { runCli } from "../../src/cli.cjs";
import { serve } from "../../src/main.cjs";
import { fakePty } from "./fake-pty.cjs";
const [profile, marker] = process.argv.slice(2);
if (profile === undefined || marker === undefined) throw Error("profile and marker arguments required");
runCli(["start", "--profile", profile], {
  launchAgent: {
    async remove() {},
    async start() {
      fs.appendFileSync(marker, "spawn\n");
      await serve({ profile, staticRoot: profile, defaultCwd: profile, spawnPty: fakePty });
    },
  },
}).then((code) => {
  process.exitCode = code;
});
