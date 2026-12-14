import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { serveLauncher, serveRetiredLauncherPackage } from "./launcher.ts";

const script = readFileSync(new URL("../launcher/run.sh", import.meta.url), "utf8");
const NOTICE = /この起動方法（npx \/ curl）は終了しました。/;

test("retired run.sh stays a #!/bin/sh script that only explains where to download", () => {
  assert.ok(script.startsWith("#!/bin/sh\n"));
  const code = script.split("\n").filter((line) => line && !line.startsWith("#")).join("\n");
  assert.doesNotMatch(code, /curl -|ditto |open |mv |cp |rm |\/releases\//);
  assert.match(code, /^exit 1$/m);
});

// npx caches the old package on every Mac that ran it; its bin runs the live /run.sh with
// `sh -c "$script" noscratch "$@"`, and `curl … | sh` pipes it to sh. Both must end with the notice.
test("run the way the cached npx bin and the curl line run it, it prints the notice and fails", () => {
  for (const run of [
    spawnSync("/bin/sh", ["-c", script, "noscratch", "--any", "args"], { encoding: "utf8" }),
    spawnSync("/bin/sh", [], { input: script, encoding: "utf8" }),
  ]) {
    assert.equal(run.status, 1);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, NOTICE);
    assert.match(run.stderr, /https:\/\/noscratch\.nowly\.co\.jp/);
    assert.match(run.stderr, /Finder や Launchpad/);
  }
});

test("GET and HEAD serve the retired script without caching; other methods are refused", async () => {
  const get = serveLauncher(new Request("https://noscratch.nowly.co.jp/run.sh"), script);
  assert.equal(get.status, 200);
  assert.equal(get.headers.get("Content-Type"), "text/x-shellscript; charset=utf-8");
  assert.equal(get.headers.get("Cache-Control"), "no-store");
  assert.equal(await get.text(), script);
  const head = serveLauncher(new Request("https://noscratch.nowly.co.jp/run.sh", { method: "HEAD" }), script);
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  const post = serveLauncher(new Request("https://noscratch.nowly.co.jp/run.sh", { method: "POST" }), script);
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("Allow"), "GET, HEAD");
});

test("/noscratch.tgz is gone: 410 with the notice, never a package", async () => {
  const gone = serveRetiredLauncherPackage(new Request("https://noscratch.nowly.co.jp/noscratch.tgz"));
  assert.equal(gone.status, 410);
  assert.equal(gone.headers.get("Cache-Control"), "no-store");
  assert.match(gone.headers.get("Content-Type") ?? "", /^text\/plain/);
  assert.match(await gone.text(), NOTICE);
  const post = serveRetiredLauncherPackage(new Request("https://noscratch.nowly.co.jp/noscratch.tgz", { method: "POST" }));
  assert.equal(post.status, 405);
});
