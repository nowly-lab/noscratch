import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { makeRuntime } from './fixtures/runtime.cjs';
import { managementCredential } from '../src/settings.cjs';
import { createManagementRequester, NOT_RUNNING_MESSAGE, type ManagementRequester } from '../src/management-client.cjs';
import type { ServerManagement } from '../src/server.cjs';
import type { ServiceDescriptor } from '../src/descriptor.cjs';
import type { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js' with { 'resolution-mode': 'import' };
const ToolResult = z.looseObject({ isError: z.boolean().optional(), content: z.array(z.looseObject({ type: z.string(), text: z.string() })).min(1) });
const Created = z.looseObject({ ok: z.literal(true), value: z.looseObject({ id: z.string(), generation: z.string() }) });
async function connectMcp(t: TestContext, requester: ManagementRequester, answer: { action: 'accept' | 'decline'; content?: Record<string, boolean> } | null = { action: 'accept', content: { confirm: true } }, asked: string[] = []): Promise<McpClient> {
  const { createManagementMcpServer } = await import('../src/management-mcp.mjs');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createManagementMcpServer({ requester, enterDelayMs: 1 });
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '0' }, answer ? { capabilities: { elicitation: { form: {} } } } : {});
  if (answer) {
    const { ElicitRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
    client.setRequestHandler(ElicitRequestSchema, async request => { asked.push(request.params.message); return answer; });
  }
  await client.connect(clientSide);
  t.after(() => client.close());
  return client;
}
async function tool(client: McpClient, name: string, args: Record<string, unknown> = {}) {
  const result = ToolResult.parse(await client.callTool({ name, arguments: args }));
  const [first] = result.content;
  if (!first) throw Error('Missing tool content');
  return { isError: result.isError === true, value: z.looseObject({}).parse(JSON.parse(first.text)) };
}
async function liveRuntime(t: TestContext) {
  const management: ServerManagement = { token: 'fixture', status() { return undefined; }, async stop() {} };
  const rt = await makeRuntime({ management });
  t.after(() => rt.cleanup());
  const token = managementCredential({ profile: rt.profile, create: true });
  if (!token) throw Error('Missing management credential');
  management.token = token;
  const descriptor: ServiceDescriptor = await rt.start();
  const requester = createManagementRequester({ profile: rt.profile, descriptor: () => descriptor });
  t.after(() => requester.close());
  return { rt, requester };
}

test('lists the tools the Mac app offers, and nothing that reaches the browser directly', async t => {
  const client = await connectMcp(t, { request: async () => ({ ok: true, value: null }), close() {} });
  const names = (await client.listTools()).tools.map(x => x.name).sort();
  assert.deepEqual(names, [
    'noscratch_cancel', 'noscratch_instruct', 'noscratch_list', 'noscratch_read', 'noscratch_roles', 'noscratch_send', 'noscratch_set_roles', 'noscratch_stop',
  ]);
});

test('over the real encrypted management transport: read the screen, type an instruction, stop the session', async t => {
  const { rt, requester } = await liveRuntime(t);
  const created = Created.parse(await requester.request({ op: 'create', requestId: 'r1', cwd: rt.profile, title: 'Fixture' }));
  const sessionId = created.value.id;
  const pty = rt.processes.at(-1);
  if (!pty) throw Error('Missing fixture PTY');
  pty.emit('案1: 了解です\r\n案2: 承知しました\r\n');
  const client = await connectMcp(t, requester);
  const read = await tool(client, 'noscratch_read', { sessionId });
  assert.equal(read.isError, false);
  assert.match(String(read.value['screen']), /案2: 承知しました/);
  const typed = await tool(client, 'noscratch_instruct', { sessionId, text: '同期の案で' });
  assert.equal(typed.isError, false);
  assert.deepEqual(pty.writes.slice(-2), ['\x1b[200~同期の案で\x1b[201~', '\r'], 'the instruction is pasted, then Enter is pressed');
  await tool(client, 'noscratch_instruct', { sessionId, text: '同期の案で\r\n語尾は丁寧に\x1b\x03' });
  assert.deepEqual(pty.writes.slice(-2), ['\x1b[200~同期の案で\n語尾は丁寧に\x1b[201~', '\r'], 'one paste keeps lines together; Esc and Ctrl-C are dropped');
  const listed = await tool(client, 'noscratch_list');
  assert.deepEqual(listed.value['replies'], [], 'a plain terminal is not a reply');
  const stopped = await tool(client, 'noscratch_stop', { sessionId });
  assert.equal(stopped.isError, false);
  const gone = await tool(client, 'noscratch_read', { sessionId });
  assert.equal(gone.isError, true);
  assert.equal(gone.value['code'], 'NOT_FOUND');
});

test('when Noscratch is not running, every tool says to start the app and nothing is started', async t => {
  let connects = 0;
  const requester = createManagementRequester({
    profile: '/nonexistent-profile',
    descriptor: () => null,
    credential: () => 'm'.repeat(64),
    connect: async () => { connects++; throw Error('must not connect'); },
  });
  const client = await connectMcp(t, requester);
  const result = await tool(client, 'noscratch_list');
  assert.equal(result.isError, true);
  assert.equal(result.value['code'], 'NOT_RUNNING');
  assert.equal(result.value['message'], NOT_RUNNING_MESSAGE);
  assert.equal(connects, 0);
});

function fakeService(attachments: { attachmentId: string; name: string; path: string; size: number; source: string }[] = [], toolName = 'slack__send_message') {
  const calls: Record<string, unknown>[] = [];
  let roles = [
    { id: 'peer', title: '同期', description: 'd', selected: true, custom: false },
    { id: 'colleague', title: '同僚', description: 'd', selected: true, custom: false },
    { id: 'manager', title: '上司・雇用主', description: 'd', selected: false, custom: false },
  ];
  const pending = [{ sendId: 's1', sessionId: 'a', provider: 'slack', toolName, text: '承知しました', maxLength: 40000, state: 'waiting', createdAt: 1, attachments, maxAttachments: 10, maxAttachmentBytes: 26214400 }];
  const requester: ManagementRequester = {
    async request(command) {
      calls.push(command);
      switch (command.op) {
        case 'list': return { ok: true, value: { sessions: [{ id: 'a', generation: 'g', state: 'running', cols: 80, rows: 24, title: 'Slack' }] } };
        case 'reply-list': return { ok: true, value: { replies: [{ sessionId: 'a', generation: 'g', provider: 'slack', workspaceName: 'nowly', conversationLabel: 'nowly', llm: 'claude', startedAt: 1 }], pending } };
        case 'pending-send-confirm': case 'pending-send-cancel': return { ok: true, value: null };
        case 'reply-preferences': {
          const next = z.looseObject({ roles: z.array(z.looseObject({ id: z.string(), title: z.string(), description: z.string(), selected: z.boolean(), custom: z.boolean() })) }).optional().parse(command['preferences']);
          if (next) roles = next.roles;
          return { ok: true, value: { provider: command['provider'], preferences: { llm: 'claude', cwd: null, roles, completed: { llm: true, cwd: true, roles: false } } } };
        }
        default: return { ok: false, code: 'UNEXPECTED', message: String(command.op) };
      }
    },
    close() {},
  };
  return { requester, calls };
}

test('the list shows each reply with its pending send and body', async t => {
  const { requester } = fakeService();
  const client = await connectMcp(t, requester);
  const listed = await tool(client, 'noscratch_list');
  const replies = z.array(z.looseObject({ sessionId: z.string(), state: z.string(), pending: z.array(z.looseObject({ sendId: z.string(), text: z.string() })) })).parse(listed.value['replies']);
  assert.equal(replies[0]?.state, 'running');
  assert.equal(replies[0]?.pending[0]?.text, '承知しました');
});

test('send confirms the pending send as written, or with the edited body; cancel cancels', async t => {
  const { requester, calls } = fakeService();
  const client = await connectMcp(t, requester);
  assert.equal((await tool(client, 'noscratch_send', { sessionId: 'a', sendId: 's1' })).isError, false);
  assert.equal((await tool(client, 'noscratch_send', { sessionId: 'a', sendId: 's1', text: '承知しました！' })).isError, false);
  const confirms = calls.filter(c => c.op === 'pending-send-confirm').map(c => c['text']);
  assert.deepEqual(confirms, ['承知しました', '承知しました！']);
  const missing = await tool(client, 'noscratch_send', { sessionId: 'a', sendId: 'nope' });
  assert.equal(missing.value['code'], 'NOT_FOUND');
  assert.equal((await tool(client, 'noscratch_cancel', { sessionId: 'a', sendId: 's1' })).isError, false);
  assert.equal(calls.filter(c => c.op === 'pending-send-cancel').length, 1);
});

test('roles: read, select by name, and add a custom role', async t => {
  const { requester } = fakeService();
  const client = await connectMcp(t, requester);
  const before = await tool(client, 'noscratch_roles', { provider: 'slack' });
  assert.equal(z.array(z.unknown()).parse(before.value['roles']).length, 3);
  const after = await tool(client, 'noscratch_set_roles', { provider: 'slack', select: ['上司・雇用主'], add: [{ title: '取引先', description: '丁寧に' }] });
  assert.deepEqual(after.value['selected'], ['上司・雇用主', '取引先']);
  const unknown = await tool(client, 'noscratch_set_roles', { provider: 'slack', select: ['存在しない'] });
  assert.equal(unknown.value['code'], 'NOT_FOUND');
});

test('when Claude Code can ask the person, send and stop wait for their yes', async t => {
  const declined = fakeService();
  const no = await connectMcp(t, declined.requester, { action: 'decline' });
  const refused = await tool(no, 'noscratch_send', { sessionId: 'a', sendId: 's1' });
  assert.equal(refused.value['code'], 'DECLINED');
  assert.equal(declined.calls.filter(c => c.op === 'pending-send-confirm').length, 0, 'nothing is sent without the yes');
  const accepted = fakeService();
  const yes = await connectMcp(t, accepted.requester, { action: 'accept', content: { confirm: true } });
  assert.equal((await tool(yes, 'noscratch_send', { sessionId: 'a', sendId: 's1' })).isError, false);
  assert.equal(accepted.calls.filter(c => c.op === 'pending-send-confirm').length, 1);
});

test('a send that times out is reported as unknown, never as failed', async t => {
  const { requester } = fakeService();
  const slow: ManagementRequester = {
    async request(command) {
      if (command.op === 'pending-send-confirm') throw Object.assign(Error('Local runtime timed out'), { code: 'CAPTURE_TIMEOUT' });
      return requester.request(command);
    },
    close() {},
  };
  const client = await connectMcp(t, slow);
  const result = await tool(client, 'noscratch_send', { sessionId: 'a', sendId: 's1' });
  assert.equal(result.value['code'], 'OUTCOME_UNKNOWN');
  assert.match(String(result.value['message']), /自動では送り直しません/);
});

test('a client that cannot ask the person cannot send or end a reply', async t => {
  const { requester, calls } = fakeService();
  const client = await connectMcp(t, requester, null);
  assert.equal((await tool(client, 'noscratch_send', { sessionId: 'a', sendId: 's1' })).value['code'], 'CONFIRMATION_UNAVAILABLE');
  assert.equal((await tool(client, 'noscratch_stop', { sessionId: 'a' })).value['code'], 'CONFIRMATION_UNAVAILABLE');
  assert.equal(calls.filter(c => c.op === 'pending-send-confirm' || c.op === 'stop').length, 0);
});

test('a dropped connection during a send is unknown, never failed', async t => {
  const { requester } = fakeService();
  const dropped: ManagementRequester = {
    async request(command) {
      if (command.op === 'pending-send-confirm') throw Object.assign(Error('Local runtime disconnected'), { code: 'CAPTURE_UNAVAILABLE' });
      return requester.request(command);
    },
    close() {},
  };
  const client = await connectMcp(t, dropped);
  assert.equal((await tool(client, 'noscratch_send', { sessionId: 'a', sendId: 's1' })).value['code'], 'OUTCOME_UNKNOWN');
});

test('stdio mode ends and closes the open management connection when stdin ends', async t => {
  const { serveManagementMcp } = await import('../src/management-mcp.mjs');
  const { PassThrough } = await import('node:stream');
  const { rt, requester } = await liveRuntime(t);
  let closed = 0;
  const watched: ManagementRequester = { request: c => requester.request(c), close: () => { closed++; requester.close(); } };
  const stdin = new PassThrough(), stdout = new PassThrough();
  const served = serveManagementMcp({ profile: rt.profile, stdin, stdout, requester: watched });
  const lines: string[] = [];
  stdout.setEncoding('utf8');
  stdout.on('data', (chunk: string) => lines.push(...chunk.split('\n').filter(Boolean)));
  stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } }) + '\n');
  stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'noscratch_list', arguments: {} } }) + '\n');
  for (let i = 0; i < 100 && !lines.some(l => l.includes('"id":2')); i++) await new Promise(r => setTimeout(r, 20));
  assert.ok(lines.some(l => l.includes('"id":2') && l.includes('replies')), 'the call went over a live management connection');
  stdin.end();
  await served;
  assert.equal(closed, 1);
});

test('send shows the person the files that go with the text and sends exactly those', async t => {
  const { requester, calls } = fakeService([{ attachmentId: 'file-1', name: '報告.pdf', path: '/Users/demo/報告.pdf', size: 4, source: 'llm' }]);
  const asked: string[] = [];
  const client = await connectMcp(t, requester, { action: 'accept', content: { confirm: true } }, asked);
  const sent = await tool(client, 'noscratch_send', { sessionId: 'a', sendId: 's1' });
  assert.deepEqual(sent.value['files'], ['報告.pdf']);
  assert.match(asked[0] ?? '', /添付ファイル:\n・報告\.pdf（\/Users\/demo\/報告\.pdf）/);
  assert.deepEqual(calls.filter(c => c.op === 'pending-send-confirm').map(c => c['attachmentIds']), [['file-1']]);
  const listed = await tool(client, 'noscratch_list');
  assert.match(JSON.stringify(listed.value), /報告\.pdf/);
});

test('a waiting knowledge entry is confirmed as a save into knowledge, not a send', async t => {
  const { requester, calls } = fakeService([], 'knowledge__save');
  const asked: string[] = [];
  const client = await connectMcp(t, requester, { action: 'accept', content: { confirm: true } }, asked);
  assert.equal((await tool(client, 'noscratch_send', { sessionId: 'a', sendId: 's1' })).isError, false);
  assert.match(asked[0] ?? '', /^次の本文をナレッジに保存します。\n\n承知しました$/);
  assert.equal(calls.filter(c => c.op === 'pending-send-confirm').length, 1);
});
