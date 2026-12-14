import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { z } from "zod";
import host = require("../terminal/native-host.cjs");
import runtimeHost = require("@slack-terminal/runtime/native-host");
import { LEGACY_EXTENSION_ID } from "@slack-terminal/runtime/extension-origins";
const EXTENSION_ORIGIN = "chrome-extension://" + LEGACY_EXTENSION_ID;

const NativeResponse = z.object({ endpoint: z.string().optional(), code: z.string().optional() });

function frame(value: object): Buffer {
  const body = Buffer.from(JSON.stringify(value)), header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}
test("desktop compatibility native host delegates to common Electron-free owner", () => {
  assert.equal(host, runtimeHost);
});
test("native bootstrap accepts fragmented Chrome framing and rejects shell payloads before effects", async () => {
  for (const valid of [true, false]) {
    const input = new PassThrough(), output = new PassThrough();
    let calls = 0;
    host.serve(input, output, EXTENSION_ORIGIN + "/", async () => {
      calls++;
      return { endpoint: "local" };
    });
    const response = new Promise<z.infer<typeof NativeResponse>>(resolve =>
      output.once("data", (value: Buffer) => resolve(NativeResponse.parse(JSON.parse(value.subarray(4).toString())))),
    );
    const request = frame(valid ? { type: "connect", protocolVersion: 2 } : { type: "connect", protocolVersion: 2, command: "sh" });
    input.write(request.subarray(0, 2));
    input.write(request.subarray(2));
    const result = await response;
    if (valid) assert.equal(result.endpoint, "local");
    else assert.equal(result.code, "INVALID_REQUEST");
    assert.equal(calls, valid ? 1 : 0);
    input.destroy();
    output.destroy();
  }
});
test("native bootstrap rejects foreign extension before reading or launching", () => {
  const input = new PassThrough(), output = new PassThrough();
  assert.equal(
    host.serve(input, output, "chrome-extension://foreign/", () => {
      throw Error("must not launch");
    }),
    false,
  );
  assert.equal(input.listenerCount("data"), 0);
});
