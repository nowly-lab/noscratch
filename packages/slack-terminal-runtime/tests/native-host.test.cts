import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createNativeHost, serve } from '../src/native-host.cjs';
import { LEGACY_EXTENSION_ID, extensionIdForPath, unpackedExtensionPath } from '../src/extension-origins.cjs';
import { createExtensionBridge } from '../src/extension-bridge.cjs';
import type { EnsureOptions } from '../src/service-owner.cjs';
const prop = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
const service = { instanceId: 'fixture', publicKey: 'fixture', endpoint: 'fixture', protocolVersion: 2, minProtocolVersion: 2, maxProtocolVersion: 2 };
test('native connect needs no Electron and uses automatic service ensure', async () => {
  let options: EnsureOptions | undefined;
  const host = createNativeHost({
    profile: '/tmp/profile',
    ensureService: async o => ((options = o), service),
    request: async (_d, c) => ({ op: c.op, connectionId: 'issued' }),
  });
  assert.equal(prop(await host({ type: 'connect', protocolVersion: 2 }), 'connectionId'), 'issued');
  assert.equal(options?.explicitStart, false);
});
test('old protocol, stopped service and arbitrary native command fail closed', async () => {
  let requests = 0;
  const host = createNativeHost({
    profile: '/tmp/profile',
    ensureService: async () => {
      throw Object.assign(Error('Stopped'), { code: 'STOPPED' });
    },
    request: async () => requests++,
  });
  await assert.rejects(host({ type: 'connect', protocolVersion: 1 }), { code: 'UPGRADE_REQUIRED' });
  await assert.rejects(host({ type: 'connect' }), { code: 'UPGRADE_REQUIRED' });
  await assert.rejects(host({ type: 'connect', protocolVersion: 2 }), { code: 'STOPPED' });
  await assert.rejects(host({ type: 'shell', command: 'whoami' }));
  assert.equal(requests, 0);
});
test('wrong extension origin is rejected before bootstrap', () => {
  let calls = 0;
  const input = new PassThrough(),
    output = new PassThrough();
  assert.equal(
    serve(input, output, 'chrome-extension://wrong/', async () => calls++),
    false,
  );
  assert.equal(calls, 0);
});
test('canonical unpacked folder origin is accepted; a foreign extension ID is not', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'native-home-')), previous = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous; fs.rmSync(home, { recursive: true, force: true }); });
  const handle = async () => ({ ok: true });
  assert.equal(serve(new PassThrough(), new PassThrough(), 'chrome-extension://' + extensionIdForPath(unpackedExtensionPath(home)) + '/', handle), true);
  assert.equal(serve(new PassThrough(), new PassThrough(), 'chrome-extension://' + 'a'.repeat(32) + '/', handle), false);
});
test('native framing replies only once and passes exact command', async () => {
  const input = new PassThrough(),
    output = new PassThrough();
  let calls = 0;
  const result = new Promise<unknown>(resolve => output.once('data', (data: Buffer) => resolve(JSON.parse(data.subarray(4).toString()))));
  serve(input, output, 'chrome-extension://' + LEGACY_EXTENSION_ID + '/', async request => (calls++, { ok: prop(request, 'type') === 'connect' }));
  const body = Buffer.from(JSON.stringify({ type: 'connect', protocolVersion: 2 }));
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length);
  input.write(Buffer.concat([head, body]));
  assert.deepEqual(await result, { ok: true });
  input.write(body);
  assert.equal(calls, 1);
});
test('unavailable provider bootstrap does not exhaust persistent browser identities', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'native-identities-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const owner = createExtensionBridge({
    profile,
    getProviders: () => null,
    getDescriptor: () => assert.fail('descriptor must not be read'),
    issueDevice: () => assert.fail('device must not be issued'),
    captures: { capture: () => assert.fail('capture must not start') },
    getManager: () => assert.fail('manager must not be read'),
  });
  for (let i = 0; i < 70; i++) await assert.rejects(owner.bootstrap(undefined), { code: 'NOT_READY' });
  assert.equal(fs.existsSync(path.join(profile, 'browser-connections.json')), false);
});
test('native thread read leaves time for two bounded Ask provider calls while bootstrap stays short',async()=>{
 const calls: { op: unknown; timeoutMs: number | undefined }[]=[];
 const host=createNativeHost({profile:'/tmp/native-deadline-fixture',ensureService:async()=>service,requestBridge:async(_d,c,_auth,options)=>{calls.push({op:c.op,timeoutMs:options?.timeoutMs});return {};},credential:()=> 'fixture'});
 await host({type:'connect',protocolVersion:2});
 await host({type:'read-thread',protocolVersion:2,identity:{connectionId:randomUUID(),secret:'a'.repeat(64)},tabId:7,target:{workspaceId:'T123456',channelId:'C123456',threadTs:'1710000000.000001',messageTs:'1710000000.000001'}});
 assert.deepEqual(calls,[{op:'extension-bootstrap',timeoutMs:15000},{op:'extension-read-thread',timeoutMs:75000}]);
});
