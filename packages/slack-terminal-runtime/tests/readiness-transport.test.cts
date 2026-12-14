import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRuntime } from './fixtures/runtime.cjs';
import { managementCredential } from '../src/settings.cjs';
import { createServiceClient } from '../../../apps/desktop/terminal/service-client.cjs';
import type { ServerManagement } from '../src/server.cjs';
import type { LlmReadiness } from '../src/types.cjs';
type ClientResponse = Awaited<ReturnType<ReturnType<typeof createServiceClient>['request']>>;
const engineOf = (r: ClientResponse): LlmReadiness | undefined => r.ok && r.value && 'engine' in r.value ? r.value.engine : undefined;

test('readiness survives the encrypted transport and the client can start a terminal', async t => {
  // The management stop/status hooks are never reached here; the server type requires them.
  const management: ServerManagement = { token: 'fixture-management-token', status() { return undefined; }, async stop() {} };
  const rt = await makeRuntime({ management, checkLlm: async llm => ({ llm, state: 'ready', code: null }) });
  t.after(() => rt.cleanup());
  // Use the same credential reader as the native client while keeping the profile disposable.
  const token = managementCredential({ profile: rt.profile, create: true });
  if (!token) throw Error('Missing management credential');
  management.token = token;
  const descriptor = await rt.start();
  const client = createServiceClient({ profile: rt.profile, ensureService: async () => descriptor });
  t.after(() => client.disconnect());
  await client.initialize();
  const readiness = await client.request({ op: 'reply-readiness', appId: rt.instanceId, provider: 'slack' });
  assert.equal(readiness.ok, true);
  assert.deepEqual(engineOf(readiness), { llm: 'claude', state: 'ready', code: null });
  const started = await client.request({ op: 'create', appId: rt.instanceId, requestId: 'start', cwd: rt.profile, title: 'Fixture' });
  assert.equal(started.ok, true);
});
test('a 40,000-character Japanese confirmation crosses the encrypted management transport and gets a protocol response', async t => {
  const management: ServerManagement = { token: 'fixture-management-token', status() { return undefined; }, async stop() {} };
  const rt = await makeRuntime({ management });
  t.after(() => rt.cleanup());
  const token = managementCredential({ profile: rt.profile, create: true });
  if (!token) throw Error('Missing management credential');
  management.token = token;
  const descriptor = await rt.start();
  const client = createServiceClient({ profile: rt.profile, ensureService: async () => descriptor });
  t.after(() => client.disconnect());
  await client.initialize();
  const confirm = (text: string) => client.request({ op: 'pending-send-confirm', appId: rt.instanceId, sessionId: '0f8fad5b-d9cb-469f-a165-70867728950e', sendId: '7c9e6679-7425-40de-944b-e07fc1f90ae7', text });
  const longest = await confirm('あ'.repeat(40000));
  assert.equal(longest.ok, false);
  assert.equal(longest.ok ? undefined : longest.code, 'SESSION_ENDED');
  // The 40,000-character schema limit still holds at the client boundary.
  await assert.rejects(confirm('あ'.repeat(40001)), { name: 'ZodError' });
  assert.equal((await client.request({ op: 'list', appId: rt.instanceId })).ok, true);
});
