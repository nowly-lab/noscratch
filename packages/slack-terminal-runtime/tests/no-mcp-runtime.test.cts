import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { makeRuntime } from './fixtures/runtime.cjs';
import { upstream, target } from './provider-harness.cjs';
import { OUTBOX_PLACEHOLDER, OUTBOX_SHELL_PLACEHOLDER, outboxShellLines } from '../src/outbox.cjs';
import type { ProviderSupervisor } from '../src/runtime.cjs';
import type { PtyOptions } from '../src/types.cjs';

const defined = <T,>(value: T | null | undefined, what: string): T => {
  if (value === null || value === undefined) throw Error('Missing ' + what);
  return value;
};
const until = async (check: () => boolean, ms = 5000) => {
  for (const start = Date.now(); !check(); ) {
    if (Date.now() - start > ms) throw Error('timed out');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
};

async function startReply(t: TestContext, toolMode: 'mcp' | 'files') {
  const h = await upstream();
  const provider: ProviderSupervisor = { ...h, start: async () => {}, stop: () => h.disconnect() };
  const launched: { prompt: string; options: PtyOptions }[] = [];
  const rt = await makeRuntime({ toolMode, providerFactory: () => provider, spawnReply: (prompt, options) => { launched.push({ prompt, options }); return { write() {}, resize() {}, kill() {}, onData() {}, onExit() {} }; } });
  t.after(() => rt.cleanup());
  await rt.start();
  const credentialRef = rt.replyBindings.registerCapture({ target, tabId: 7, principal: 'owner', expiresAt: 1000 });
  const created = await rt.manager.createReplySession('panel', { op: 'create', appId: rt.instanceId, requestId: 'r1', cwd: rt.profile, title: 'r1', codexPrompt: `send.md: ${OUTBOX_PLACEHOLDER}/send.md` }, { target, credentialRef }, 'owner');
  assert.equal(created.ok, true, JSON.stringify(created));
  return { rt, launched: defined(launched[0], 'launched reply') };
}

test('in no-MCP mode a reply gets an outbox instead of an MCP credential, and send.md reaches the send panel', { timeout: 20000 }, async t => {
  const { rt, launched } = await startReply(t, 'files');
  assert.equal(launched.options.mcp, undefined);
  const outbox = defined(launched.options.outbox, 'outbox');
  assert.equal(launched.prompt, `send.md: ${outbox.dir}/send.md`);
  assert.equal(outbox.send, path.join(outbox.dir, 'send.md'));
  // Saved knowledge is read from the working folder; the outbox holds no copy.
  assert.equal(fs.existsSync(path.join(outbox.dir, 'knowledge')), false);
  fs.writeFileSync(outbox.send, 'ファイルからの返信\n');
  await until(() => JSON.stringify(rt.replyControl.list()).includes('ファイルからの返信'));
  await until(() => fs.existsSync(path.join(outbox.dir, 'result.json')));
  assert.match(fs.readFileSync(path.join(outbox.dir, 'result.json'), 'utf8'), /AWAITING_USER_CONFIRMATION/);
});

test('in MCP mode nothing changes: an MCP credential and no outbox', { timeout: 20000 }, async t => {
  const { launched } = await startReply(t, 'mcp');
  assert.ok(launched.options.mcp);
  assert.equal(launched.options.outbox, undefined);
});

test('a reply started from a message in no-MCP mode is told to write its outbox, with the real folder', { timeout: 20000 }, async t => {
  const launched: { prompt: string; options: PtyOptions }[] = [];
  const rt = await makeRuntime({ toolMode: 'files', resolveCapture: async () => ({ target }), spawnReply: (prompt, options) => { launched.push({ prompt, options }); return { write() {}, resize() {}, kill() {}, onData() {}, onExit() {} }; } });
  t.after(() => rt.cleanup());
  const context = { workspaceId: target.workspaceId, workspaceName: 'Fixture', channelId: target.conversationId, messageTs: target.messageId, threadTs: target.threadId, messages: [{ ts: target.messageId, author: 'User', text: 'Reply' }], completeness: 'complete', note: '' };
  const response = await rt.command('panel', 'reply-start', { requestId: 'files', issuedAt: 0, captureId: 'capture', context });
  assert.equal(JSON.stringify(response).includes('"ok":true'), true, JSON.stringify(response));
  const first = defined(launched[0], 'launched reply');
  const outbox = defined(first.options.outbox, 'outbox');
  assert.ok(first.prompt.includes(`${outbox.dir}/send.md`));
  assert.ok(!first.prompt.includes(OUTBOX_PLACEHOLDER));
  // The paste-ready command for when the file cannot be written names the same folder.
  assert.ok(first.prompt.includes(`${outboxShellLines(outbox.dir)}\nnoscratch_put() {`));
  assert.ok(first.prompt.includes('\nnoscratch_put send.md\n```'));
  assert.ok(!first.prompt.includes(OUTBOX_SHELL_PLACEHOLDER));
  assert.ok(!first.prompt.includes('__send_message'));
});

test('after resuming saved replies, outbox folders no reply owns are removed (in either mode)', { timeout: 20000 }, async t => {
  for (const toolMode of ['files', 'mcp'] as const) {
    // The service starts on a profile that already holds a folder left from before.
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-runtime-'));
    const stray = path.join(fs.realpathSync(profile), 'outbox', '00000000-0000-0000-0000-000000000000');
    fs.mkdirSync(stray, { recursive: true });
    fs.writeFileSync(path.join(stray, 'send.md'), '未送信');
    const rt = await makeRuntime({ toolMode, profile, resolveCapture: async () => ({ target }) });
    t.after(() => rt.cleanup());
    await rt.resumeSaved();
    assert.equal(fs.existsSync(stray), false, toolMode);
  }
});
