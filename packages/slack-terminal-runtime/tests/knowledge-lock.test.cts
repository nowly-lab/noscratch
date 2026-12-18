import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as nodeFs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createKnowledgeStore, knowledgeDirectory } from '../src/knowledge.cjs';
import type { KnowledgeDraft } from '../src/knowledge-contracts.cjs';
import { errorCode } from '../src/errors.cjs';
import type { FileSystem } from '../src/descriptor.cjs';
import { saveInChild } from './knowledge-child.cjs';

function fixture(t: TestContext, fs?: FileSystem) {
  const profile = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-lock-'));
  t.after(() => nodeFs.rmSync(profile, { recursive: true, force: true }));
  const dir = knowledgeDirectory(profile), lock = path.join(dir, '.lock');
  nodeFs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const store = createKnowledgeStore({ folder: profile, lockTimeoutMs: 100, ...(fs ? { fs } : {}) });
  return { profile, dir, lock, store };
}
const draft = (text: string): KnowledgeDraft =>
  ({ provider: 'slack', workspaceId: 'T000AAA', text, sourceUrl: 'https://app.slack.com/client/T000AAA/C000', sourceTitle: 'Fixture' });
const rejectsWith = async (run: () => Promise<unknown>): Promise<string | undefined> => {
  try { await run(); } catch (error) { return errorCode(error); }
  return undefined;
};
// A pid that existed and has exited (ESRCH when signalled).
const deadPid = (): number => {
  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  return Number(child.stdout);
};
const writeOwner = (lock: string, owner: object | string) => {
  nodeFs.mkdirSync(lock, { mode: 0o700 });
  nodeFs.writeFileSync(path.join(lock, 'owner.json'), typeof owner === 'string' ? owner : JSON.stringify(owner), { mode: 0o600 });
};
const lockLeftovers = (dir: string) => nodeFs.readdirSync(dir).filter(name => name.startsWith('.lock'));

// The knowledge lock is owned by whoever writes owner.json while holding the marker, not by
// mkdir, so an owner-less lock left by a crash is taken over instead of failing closed.
test('L1: an owner-less lock left by a crash is taken over and the save succeeds', async t => {
  const { dir, lock, store } = fixture(t);
  nodeFs.mkdirSync(lock, { mode: 0o700 });
  assert.equal((await store.save(draft('本文'))).created, true);
  assert.deepEqual(lockLeftovers(dir), []);
});

test('L11: a lock whose owner crashed while holding the marker, before writing its record, is recovered', async t => {
  const { dir, lock, store } = fixture(t);
  nodeFs.mkdirSync(lock, { mode: 0o700 });
  nodeFs.writeFileSync(path.join(lock, 'reclaim'), JSON.stringify({ v: 1, pid: deadPid(), token: randomUUID() }), { mode: 0o600 });
  assert.equal((await store.save(draft('本文'))).created, true);
  assert.deepEqual(lockLeftovers(dir), []);
});

test('L12: a process whose mkdir created the lock does not own it when another took it over first', async t => {
  let adopted = false;
  const fs: FileSystem = {
    ...nodeFs,
    mkdirSync: ((file: nodeFs.PathLike, options?: nodeFs.MakeDirectoryOptions) => {
      const made = nodeFs.mkdirSync(file, options);
      // Right after this mkdir, before this process looks inside, another live process takes the lock.
      if (!adopted && String(file).endsWith(`${path.sep}.lock`)) {
        adopted = true;
        nodeFs.writeFileSync(path.join(String(file), 'owner.json'), JSON.stringify({ pid: process.pid, token: 'adopter' }), { mode: 0o600 });
      }
      return made;
    }) as typeof nodeFs.mkdirSync,
  };
  const { dir, lock, store } = fixture(t, fs);
  assert.equal(await rejectsWith(() => store.save(draft('本文'))), 'KNOWLEDGE_BUSY');
  assert.equal(adopted, true);
  assert.equal(JSON.parse(nodeFs.readFileSync(path.join(lock, 'owner.json'), 'utf8')).token, 'adopter');
  assert.equal(nodeFs.existsSync(path.join(dir, 'index.json')), false);
});

test('L2: a live owner with another token keeps its lock and the save is busy', async t => {
  const { lock, store } = fixture(t);
  writeOwner(lock, { pid: process.pid, token: 'live-owner' });
  assert.equal(await rejectsWith(() => store.save(draft('本文'))), 'KNOWLEDGE_BUSY');
  assert.equal(JSON.parse(nodeFs.readFileSync(path.join(lock, 'owner.json'), 'utf8')).token, 'live-owner');
});

test('L3: a corrupt owner record or a non-integer pid is never reclaimed', async t => {
  for (const owner of ['{bad', JSON.stringify({ pid: 'x', token: 't' }), JSON.stringify({ pid: 1.5, token: 't' }), JSON.stringify({ token: 't' })]) {
    const { lock, store } = fixture(t);
    writeOwner(lock, owner);
    assert.equal(await rejectsWith(() => store.save(draft('本文'))), 'KNOWLEDGE_BUSY', owner);
    assert.equal(nodeFs.readFileSync(path.join(lock, 'owner.json'), 'utf8'), owner);
  }
});

test('L4: a lock whose owner provably exited is reclaimed, the save succeeds and nothing is left behind', async t => {
  const { dir, lock, store } = fixture(t);
  writeOwner(lock, { pid: deadPid(), token: 'dead-owner' });
  const { created } = await store.save(draft('回収後の本文'));
  assert.equal(created, true);
  assert.deepEqual(lockLeftovers(dir), []);
});

test('L5: a dead owner whose lock another reclaimer is already handling is left alone', async t => {
  const { lock, store } = fixture(t);
  writeOwner(lock, { pid: deadPid(), token: 'dead-owner' });
  nodeFs.mkdirSync(path.join(lock, 'reclaim'), { mode: 0o700 });
  assert.equal(await rejectsWith(() => store.save(draft('本文'))), 'KNOWLEDGE_BUSY');
  assert.equal(nodeFs.existsSync(path.join(lock, 'reclaim')), true);
  assert.equal(JSON.parse(nodeFs.readFileSync(path.join(lock, 'owner.json'), 'utf8')).token, 'dead-owner');
});

test('L6: many processes reclaiming one dead lock at once save every entry and leave no lock behind', async t => {
  for (let round = 0; round < 3; round++) {
    const { dir, lock, store } = fixture(t);
    writeOwner(lock, { pid: deadPid(), token: 'dead-owner' });
    const texts = Array.from({ length: 4 }, (_, i) => `回収競合 ${round}-${i}`);
    const results = await Promise.all(texts.map(text => saveInChild(path.dirname(dir), text)));
    assert.deepEqual(results.map(r => r.code), texts.map(() => 0), results.map(r => r.out).join(','));
    assert.deepEqual(store.search({ limit: 50 }).map(e => e.title).sort(), [...texts].sort());
    assert.deepEqual(lockLeftovers(dir), []);
  }
});

test('L9: when the owner record cannot be written only the new empty lock is removed and the save fails, not busy', async t => {
  let fail = true;
  const fs: FileSystem = {
    ...nodeFs,
    writeFileSync(file: nodeFs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: nodeFs.WriteFileOptions) {
      if (fail && String(file).includes(`${path.sep}.lock${path.sep}owner.json`)) { fail = false; throw Object.assign(Error('io'), { code: 'EIO' }); }
      nodeFs.writeFileSync(file, data, options);
    },
  };
  const { dir, store } = fixture(t, fs);
  const code = await rejectsWith(() => store.save(draft('本文')));
  assert.equal(code, 'KNOWLEDGE_WRITE_FAILED');
  assert.deepEqual(lockLeftovers(dir), []);
  assert.equal(nodeFs.existsSync(path.join(dir, 'index.json')), false);
  assert.equal((await store.save(draft('本文'))).created, true);
});

test('L10: a new lock created while a dead one is being reclaimed survives the reclaimer', async t => {
  const profile = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-lock-'));
  t.after(() => nodeFs.rmSync(profile, { recursive: true, force: true }));
  const dir = knowledgeDirectory(profile), lock = path.join(dir, '.lock');
  nodeFs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeOwner(lock, { pid: deadPid(), token: 'dead-owner' });
  let raced = false;
  const fs: FileSystem = {
    ...nodeFs,
    renameSync(from: nodeFs.PathLike, to: nodeFs.PathLike) {
      nodeFs.renameSync(from, to);
      // Right after the dead lock is moved aside, another live owner takes the lock name.
      if (!raced && String(from) === lock && String(to).includes('.lock.reclaimed.')) {
        raced = true;
        writeOwner(lock, { pid: process.pid, token: 'new-owner' });
      }
    },
  };
  const store = createKnowledgeStore({ folder: profile, lockTimeoutMs: 100, fs });
  assert.equal(await rejectsWith(() => store.save(draft('本文'))), 'KNOWLEDGE_BUSY');
  assert.equal(raced, true);
  assert.equal(JSON.parse(nodeFs.readFileSync(path.join(lock, 'owner.json'), 'utf8')).token, 'new-owner');
  assert.deepEqual(lockLeftovers(dir), ['.lock']);
  assert.equal(nodeFs.existsSync(path.join(dir, 'index.json')), false);
});
