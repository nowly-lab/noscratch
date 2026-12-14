import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { makeRuntime, type FixtureCapture } from './fixtures/runtime.cjs';
import { createReplyManager } from '../src/replies.cjs';
import { createSessionManager } from '../src/sessions.cjs';
import type { ReplyContext, Response } from '../src/types.cjs';
const Folders = z.looseObject({ folders: z.record(z.string(), z.looseObject({ path: z.string() })) });
const cwdOf = (r: Response): string | null => {
  if (r.ok && r.value && 'cwd' in r.value) return r.value.cwd;
  throw Error('Expected a response with a working directory');
};
const messageOf = (r: Response): string | undefined => r.ok ? undefined : r.message;
const code = (r: Response): string | undefined => r.ok ? undefined : r.code;
const context = ({
  provider = 'slack',
  workspaceId = 'T123456',
  messageTs = '1234567890.123456',
}: { provider?: 'slack' | 'chatwork' | 'gmail'; workspaceId?: string; messageTs?: string } = {}): ReplyContext => {
  const messages = [{ ts: messageTs, author: 'a', text: 'hello' }];
  if (provider === 'gmail') return {
    provider,
    workspaceId,
    workspaceName: 'Workspace',
    accountEmail: 'person@example.com', sourceUrl: 'https://mail.google.com/mail/u/0/#inbox/thread', subject: 'Subject',
    channelId: 'abcdef1234567890',
    messageTs,
    threadTs: 'abcdef1234567890',
    messages,
    completeness: 'complete',
    note: '',
  };
  if (provider === 'chatwork') return {
    provider,
    workspaceId,
    workspaceName: 'Workspace',
    channelId: workspaceId.slice(2),
    messageTs,
    threadTs: messageTs,
    messages,
    completeness: 'complete',
    note: '',
  };
  return {
    workspaceId,
    workspaceName: 'Workspace',
    channelId: 'C123456',
    messageTs,
    threadTs: messageTs,
    messages,
    completeness: 'complete',
    note: '',
  };
};
const captureFor = (c: ReplyContext): FixtureCapture => ({
  target: {
    provider: c.provider || 'slack',
    connectionId: 'trusted',
    accountId: (c.provider === 'gmail' ? c.accountEmail : undefined) || 'account',
    workspaceId: c.workspaceId,
    conversationId: c.channelId ?? '',
    threadId: c.threadTs,
    messageId: c.messageTs,
  },
});
for (const workspaceId of ['T123456', 'CW12345678901234567890', 'GM0123456789ABCDEF01234567'])
  test('headless saves valid path for ' + workspaceId + ' and rejects nonexistent path', async t => {
    const rt = await makeRuntime();
    t.after(() => rt.cleanup());
    const workspace = { workspaceId, workspaceName: 'Workspace' };
    const bad = await rt.command('panel', 'workspace-folder', {
      requestId: 'bad',
      workspace,
      cwd: rt.profile + '/missing',
    });
    assert.equal(bad.ok, false);
    const saved = await rt.command('panel', 'workspace-folder', { requestId: 'save', workspace, cwd: rt.profile });
    assert.equal(saved.ok, true);
    assert.equal(cwdOf(saved), fs.realpathSync(rt.profile));
    const after = await rt.command('panel', 'workspace-folder', {
      requestId: 'bad-again',
      workspace,
      cwd: rt.profile + '/missing',
    });
    assert.equal(after.ok, false);
    const data = Folders.parse(JSON.parse(fs.readFileSync(rt.profile + '/workspace-folders.json', 'utf8')));
    assert.equal(data.folders[workspaceId].path, fs.realpathSync(rt.profile));
  });
test('headless first reply provisions and saves the app-managed workspace without another click', async t => {
  let captures = 0;
  const reply = context();
  const rt = await makeRuntime({
    headless: true,
    managedDefault: true,
    resolveCapture: async () => (captures++, captureFor(reply)),
  });
  t.after(() => rt.cleanup());
  const result = await rt.command('panel', 'reply-start', { requestId: 'first-click', issuedAt: 0, captureId: 'capture', context: reply });
  assert.equal(result.ok, true);
  assert.equal(captures, 1);
  const expected = fs.realpathSync(path.join(rt.defaultCwd, 'slack', reply.workspaceId));
  assert.equal(cwdOf(result), expected);
  assert.equal(Folders.parse(JSON.parse(fs.readFileSync(path.join(rt.profile, 'workspace-folders.json'), 'utf8'))).folders[reply.workspaceId].path, expected);
});
test('managed defaults isolate providers and workspaces', async t => {
  const rt = await makeRuntime({ headless: true, managedDefault: true, resolveCapture: async ({context:c}) => captureFor(c) });
  t.after(() => rt.cleanup());
  const cases = [
    context(),
    context({ provider: 'chatwork', workspaceId: 'CW12345678901234567890', messageTs: '2154944676384604160' }),
    context({ provider: 'gmail', workspaceId: 'GM0123456789ABCDEF01234567', messageTs: 'abcdef1234567891' }),
  ];
  const paths: (string | null)[] = [];
  for (const [index, reply] of cases.entries()) {
    const result = await rt.command('panel', 'reply-start', { requestId: 'provider-' + index, issuedAt: 0, captureId: 'capture-' + index, context: reply });
    assert.equal(result.ok, true);
    paths.push(cwdOf(result));
  }
  assert.deepEqual(paths, cases.map(reply => fs.realpathSync(path.join(rt.defaultCwd, reply.provider || 'slack', reply.workspaceId))));
  assert.equal(new Set(paths).size, cases.length);
});
test('parallel first replies converge on one managed folder and explicit override still wins', async t => {
  const reply = context();
  const rt = await makeRuntime({ headless: true, managedDefault: true, resolveCapture: async ({context:c}) => captureFor(c) });
  t.after(() => rt.cleanup());
  const [first, second] = await Promise.all(['a','b'].map(key => rt.command(key, 'reply-start', { requestId: key, issuedAt: 0, captureId: key, context: reply }, key)));
  assert.equal(first.ok, true); assert.equal(second.ok, true); assert.equal(cwdOf(first), cwdOf(second));
  const explicit = path.join(rt.profile, 'explicit'); fs.mkdirSync(explicit);
  const changed = await rt.command('panel', 'workspace-folder', { requestId: 'change', workspace: {workspaceId: reply.workspaceId, workspaceName: reply.workspaceName}, cwd: explicit });
  assert.equal(changed.ok, true); assert.equal(cwdOf(changed), fs.realpathSync(explicit));
  const next = context({ messageTs: '1234567890.999999' });
  const third = await rt.command('c', 'reply-start', { requestId: 'c', issuedAt: 0, captureId: 'c', context: next }, 'c');
  assert.equal(cwdOf(third), fs.realpathSync(explicit));
});
test('symlinked managed workspace is not followed; the reply runs in the temporary folder', async t => {
  let captures = 0;
  const reply = context();
  const rt = await makeRuntime({ headless: true, managedDefault: true, resolveCapture: async () => (captures++, captureFor(reply)) });
  t.after(() => rt.cleanup());
  const outside = path.join(rt.profile, 'outside'); fs.mkdirSync(outside);
  fs.mkdirSync(path.join(rt.defaultCwd, 'slack'));
  fs.symlinkSync(outside, path.join(rt.defaultCwd, 'slack', reply.workspaceId));
  const result = await rt.command('panel', 'reply-start', { requestId: 'unsafe', issuedAt: 0, captureId: 'unsafe', context: reply });
  assert.equal(cwdOf(result), fs.realpathSync(path.join(rt.profile, 'temporary', 'slack', reply.workspaceId)));
  assert.equal(captures, 1);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.equal(fs.existsSync(path.join(rt.profile, 'workspace-folders.json')), false, 'a temporary folder is never saved');
});
test('corrupt settings stay unchanged and return an explicit error', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-runtime-corrupt-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const raw = '{broken'; fs.writeFileSync(path.join(profile, 'workspace-folders.json'), raw, {mode:0o600});
  const appId=randomUUID();
  const manager=createReplyManager({manager:{...createSessionManager({spawn:()=>assert.fail('unexpected terminal spawn'),shell:'/bin/zsh',cwd:profile}),appId,beginUpdateWork:()=>()=>{},request:async()=>{throw Error('unexpected');},list:()=>[]},userData:profile,defaultDirectory:profile,chooseDirectory:async()=>null,resolveCapture:async()=>{throw Error('unexpected');},now:()=>0});
  const result=await manager.request('panel',{op:'reply-start',appId,requestId:'corrupt',issuedAt:0,captureId:'capture',context:context()});
  assert.equal(code(result),'SETTINGS_INVALID'); assert.equal(fs.readFileSync(path.join(profile,'workspace-folders.json'),'utf8'),raw);
});
test('successful reply receipt still wins if saved cwd later disappears', async t => {
  const reply = {
    workspaceId: 'T123456',
    workspaceName: 'Test',
    channelId: 'C123456',
    messageTs: '1234567890.123456',
    threadTs: '1234567890.123456',
    messages: [{ ts: '1234567890.123456', author: 'a', text: 'hello' }],
    completeness: 'complete',
    note: '',
  };
  const rt = await makeRuntime({
    headless: true,
    resolveCapture: async () => ({
      target: {
        provider: 'slack',
        connectionId: 'trusted',
        accountId: 'account',
        workspaceId: reply.workspaceId,
        conversationId: reply.channelId,
        threadId: reply.threadTs,
        messageId: reply.messageTs,
      },
    }),
  });
  t.after(() => rt.cleanup());
  const cwd = rt.profile + '/workspace';
  fs.mkdirSync(cwd);
  await rt.command('panel', 'workspace-folder', {
    requestId: 'save',
    workspace: { workspaceId: reply.workspaceId, workspaceName: 'Test' },
    cwd,
  });
  const command = { requestId: 'click', issuedAt: 0, captureId: 'capture', context: reply };
  const first = await rt.command('panel', 'reply-start', command);
  assert.equal(first.ok, true);
  fs.rmdirSync(cwd);
  assert.deepEqual(await rt.command('panel', 'reply-start', command), first);
  assert.equal(rt.liveOwnedChildren(), 1);
});
