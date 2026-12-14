import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { makeRuntime } from './fixtures/runtime.cjs';
import type { Response, Session, Snapshot } from '../src/types.cjs';
const session = (r: Response): Session => { if (r.ok && r.value && 'id' in r.value) return r.value; throw Error('Expected a session response'); };
const snapshot = (r: Response): Snapshot => { if (r.ok && r.value && 'ansi' in r.value) return r.value; throw Error('Expected a snapshot response'); };
const code = (r: Response): string | undefined => r.ok ? undefined : r.code;
const SavedFolders = z.looseObject({ version: z.number(), folders: z.record(z.string(), z.looseObject({ provider: z.string(), path: z.string() })) });
const context = (messageTs = '1710000000.000001') => ({
  workspaceId: 'T123456', workspaceName: 'Fixture', channelId: 'C123456',
  messageTs, threadTs: messageTs, completeness: 'complete', note: '',
  messages: [{ ts: messageTs, author: 'User', text: 'Draft a reply' }],
});

test('extraction preserves reconnect receipts and saved folders while isolating new reply clicks', async () => {
  const rt = await makeRuntime({resolveCapture:async({context:c})=>({target:{provider:'slack',connectionId:'fixture-profile',accountId:'U123456',workspaceId:c.workspaceId,conversationId:c.channelId ?? '',threadId:c.threadTs,messageId:c.messageTs},credentialRef:'fixture'})});
  try {
    const first = await rt.command('a', 'reply-start', { requestId: 'r1', issuedAt:0,captureId:'c1', context: context() }, 'device');
    assert.equal(first.ok, true);
    rt.manager.disconnect('a');
    const retry = await rt.command('b', 'reply-start', { requestId: 'r1', issuedAt:0,captureId:'c1', context: context() }, 'device');
    assert.equal(session(retry).id, session(first).id);
    const next = await rt.command('b', 'reply-start', { requestId: 'r2',issuedAt:0,captureId:'c2', context: context('1710000001.000001') }, 'device');
    assert.notEqual(session(next).id, session(first).id);
    assert.equal(rt.processes.length, 2);
    assert.equal(rt.processes[0].prompts.length,0);
    const saved = SavedFolders.parse(JSON.parse(fs.readFileSync(path.join(rt.profile, 'workspace-folders.json'), 'utf8')));
    assert.equal(saved.version, 2);
    assert.equal(saved.folders.T123456.provider, 'slack');
    assert.equal(saved.folders.T123456.path, fs.realpathSync(path.join(rt.profile, 'slack', 'T123456')));
  } finally { await rt.cleanup(); }
});

test('extraction preserves terminal output snapshots, controller handoff and validation', async () => {
  const rt = await makeRuntime();
  try {
    const created = await rt.command('a', 'create', { requestId: 'create', cwd: rt.profile, title: 'Terminal' });
    assert.equal(created.ok, true);
    const target = { sessionId: session(created).id, generation: session(created).generation };
    rt.processes[0].emit('retained terminal output');
    const attached = await rt.command('b', 'attach', target);
    assert.match(snapshot(attached).ansi, /retained terminal output/);
    assert.equal((await rt.command('a', 'input', { ...target, data: 'a' })).ok, true);
    assert.equal((await rt.command('b', 'input', { ...target, data: 'b' })).ok, true);
    assert.equal(rt.manager.list()[0].controller, 'b');
    assert.deepEqual(rt.processes[0].writes, ['a', 'b']);
    assert.equal(code(await rt.command('a', 'input', { ...target, generation: 'stale', data: 'x' })), 'STALE_SESSION');
  } finally { await rt.cleanup(); }
});
