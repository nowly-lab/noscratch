import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as nodeFs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createKnowledgeStore, knowledgeDirectory, knowledgeFailure, knowledgeStores, KNOWLEDGE_MESSAGES } from '../src/knowledge.cjs';
import { KNOWLEDGE_ENTRY_LIMIT, type KnowledgeDraft } from '../src/knowledge-contracts.cjs';
import { errorCode } from '../src/errors.cjs';
import type { FileSystem } from '../src/descriptor.cjs';
import { saveInChild } from './knowledge-child.cjs';

function fixture(t: TestContext, fs?: FileSystem) {
  const profile = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-'));
  t.after(() => nodeFs.rmSync(profile, { recursive: true, force: true }));
  let clock = Date.UTC(2026, 11, 17, 9, 0, 0), next = 0;
  const store = createKnowledgeStore({ folder: profile, now: () => clock, newId: () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`, ...(fs ? { fs } : {}) });
  return { profile, store, dir: knowledgeDirectory(profile), tick: () => { clock += 1000; } };
}
const draft = (text: string, sourceUrl = 'https://app.slack.com/client/T000AAA/C000'): KnowledgeDraft =>
  ({ provider: 'slack', workspaceId: 'T000AAA', text, sourceUrl, sourceTitle: 'general - Fixture - Slack' });
const rejectsWith = async (run: () => Promise<unknown>): Promise<string | undefined> => {
  try { await run(); } catch (error) { return errorCode(error); }
  return undefined;
};
const throwsWith = (run: () => unknown): string | undefined => {
  try { run(); } catch (error) { return errorCode(error); }
  return undefined;
};
const entryFiles = (dir: string): string[] => nodeFs.existsSync(path.join(dir, 'entries')) ? nodeFs.readdirSync(path.join(dir, 'entries')).sort() : [];

test('save writes an index entry and a private detail file with the full text', async t => {
  const { store, dir, profile } = fixture(t);
  const text = '  リリース手順\n\n1. タグを打つ\n2. ノートを書く  ';
  const { entry, created } = await store.save(draft(text));
  assert.equal(created, true);
  assert.equal(entry.title, 'リリース手順');
  assert.equal(entry.summary, 'リリース手順 1. タグを打つ 2. ノートを書く');
  assert.equal(entry.workspaceId, 'T000AAA');
  assert.equal(entry.file, `entries/${entry.id}.md`);
  assert.equal(dir, path.join(profile, 'knowledge'));
  assert.equal(nodeFs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(nodeFs.statSync(path.join(dir, 'index.json')).mode & 0o777, 0o600);
  const detail = path.join(dir, entry.file);
  assert.equal(nodeFs.statSync(detail).mode & 0o777, 0o600);
  const markdown = nodeFs.readFileSync(detail, 'utf8');
  assert.match(markdown, /^# リリース手順\n/);
  assert.match(markdown, /- 出典: general - Fixture - Slack https:\/\/app\.slack\.com\/client\/T000AAA\/C000/);
  assert.ok(markdown.endsWith(`\n---\n\n${text}\n`));
  const index = JSON.parse(nodeFs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
  assert.equal(index.version, 1);
  assert.deepEqual(index.entries.map((e: { id: string }) => e.id), [entry.id]);
  assert.equal(store.read(entry.id).text, text);
  assert.equal(nodeFs.existsSync(path.join(dir, '.lock')), false);
});

test('the same text from the same page is saved once; another page is a new entry', async t => {
  const { store } = fixture(t);
  const first = await store.save(draft('同じ本文'));
  const again = await store.save(draft('同じ本文'));
  assert.equal(again.created, false);
  assert.equal(again.entry.id, first.entry.id);
  const other = await store.save(draft('同じ本文', 'https://app.slack.com/client/T000AAA/C001'));
  assert.equal(other.created, true);
  assert.equal(store.search().length, 2);
});

test('search matches title, summary and source title without case, newest first, with a limit', async t => {
  const { store, tick } = fixture(t);
  const a = await store.save(draft('Deploy checklist'));
  tick();
  const b = await store.save({ ...draft('別の話題'), sourceTitle: 'DEPLOY channel' });
  tick();
  await store.save(draft('無関係'));
  assert.deepEqual(store.search({ query: 'deploy' }).map(e => e.id), [b.entry.id, a.entry.id]);
  assert.equal(store.search({ limit: 1 }).length, 1);
  assert.equal(store.search({ query: '', limit: 50 }).length, 3);
  assert.deepEqual(store.search({ query: '存在しない語' }), []);
});

test('a scope isolates by provider and workspace together, never by the workspace string alone', async t => {
  const { store } = fixture(t);
  // The Slack id format also accepts "CW123456", the shape of a Chatwork room workspace.
  const slack = await store.save({ ...draft('Slack側の本文'), workspaceId: 'CW123456' });
  const chatwork = await store.save({ provider: 'chatwork', workspaceId: 'CW123456', text: 'Chatwork側の本文', sourceUrl: 'https://www.chatwork.com/#!rid123456', sourceTitle: 'Chatwork' });
  const other = await store.save({ ...draft('別ワークスペース'), workspaceId: 'T999ZZZ' });
  const none = await store.save({ ...draft('ワークスペース無し'), workspaceId: null });
  const scope = { provider: 'chatwork', workspaceId: 'CW123456' } as const;
  assert.deepEqual(store.search({ scope }).map(e => e.id), [chatwork.entry.id]);
  assert.equal(store.read(chatwork.entry.id, scope).text, 'Chatwork側の本文');
  for (const id of [slack.entry.id, other.entry.id, none.entry.id])
    assert.equal(throwsWith(() => store.read(id, scope)), 'KNOWLEDGE_NOT_FOUND');
  assert.deepEqual(store.search({ scope: { provider: 'slack', workspaceId: 'CW123456' } }).map(e => e.id), [slack.entry.id]);
  // Without a scope (the CLI) every entry is readable.
  assert.equal(store.search({ limit: 50 }).length, 4);
  assert.equal(store.read(none.entry.id).text, 'ワークスペース無し');
});

test('reading an unknown id or an entry whose detail file is gone fails with a code', async t => {
  const { dir, store } = fixture(t);
  assert.equal(throwsWith(() => store.read('00000000-0000-4000-8000-999999999999')), 'KNOWLEDGE_NOT_FOUND');
  assert.equal(throwsWith(() => store.read('../index')), 'KNOWLEDGE_NOT_FOUND');
  const { entry } = await store.save(draft('消える本文'));
  nodeFs.rmSync(path.join(dir, entry.file));
  assert.equal(throwsWith(() => store.read(entry.id)), 'KNOWLEDGE_MISSING');
  assert.equal((await store.save(draft('次の本文'))).created, true);
});

test('a hand-edited detail file still returns the text after the header', async t => {
  const { dir, store } = fixture(t);
  const { entry } = await store.save(draft('元の本文'));
  const file = path.join(dir, entry.file), markdown = nodeFs.readFileSync(file, 'utf8');
  // Edit the body only; the title line repeats the first line of the text.
  nodeFs.writeFileSync(file, markdown.slice(0, markdown.lastIndexOf('元の本文')) + '書き直した本文\n---\n\n区切りを含む\n');
  assert.equal(store.read(entry.id).text, '書き直した本文\n---\n\n区切りを含む');
});

test('a corrupt or linked index fails closed and is never overwritten', async t => {
  const { profile, dir, store } = fixture(t);
  nodeFs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  nodeFs.writeFileSync(path.join(dir, 'index.json'), '{bad', { mode: 0o600 });
  assert.equal(await rejectsWith(() => store.save(draft('本文'))), 'KNOWLEDGE_INVALID');
  assert.equal(throwsWith(() => store.search()), 'KNOWLEDGE_INVALID');
  assert.equal(nodeFs.readFileSync(path.join(dir, 'index.json'), 'utf8'), '{bad');
  nodeFs.rmSync(path.join(dir, 'index.json'));
  const outside = path.join(profile, 'outside.json');
  nodeFs.writeFileSync(outside, JSON.stringify({ version: 1, entries: [] }), { mode: 0o600 });
  nodeFs.symlinkSync(outside, path.join(dir, 'index.json'));
  assert.equal(await rejectsWith(() => store.save(draft('本文'))), 'KNOWLEDGE_INVALID');
  assert.equal(nodeFs.readFileSync(outside, 'utf8'), JSON.stringify({ version: 1, entries: [] }));
  assert.deepEqual(entryFiles(dir), []);
});

test('invalid drafts are refused before anything is written', async t => {
  const { dir, store } = fixture(t);
  for (const bad of [draft(''), draft('   \n '), draft('x'.repeat(32001)), draft('本文', 'http://app.slack.com/'), draft('本文', 'javascript:alert(1)'), { ...draft('本文'), workspaceId: 'lower' }])
    assert.equal(await rejectsWith(() => store.save(bad)), 'INVALID_REQUEST');
  assert.equal(nodeFs.existsSync(path.join(dir, 'index.json')), false);
});

test('a full index refuses the next save and keeps every existing entry', async t => {
  const { dir, store } = fixture(t);
  nodeFs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const entries = Array.from({ length: KNOWLEDGE_ENTRY_LIMIT }, (_, i) => {
    const id = `00000000-0000-4000-9000-${String(i).padStart(12, '0')}`;
    return { id, title: `t${i}`, summary: `s${i}`, provider: 'slack', workspaceId: null, sourceUrl: 'https://app.slack.com/', sourceTitle: 'x', savedAt: i, chars: 2, digest: 'a'.repeat(64), file: `entries/${id}.md` };
  });
  nodeFs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ version: 1, entries }), { mode: 0o600 });
  assert.equal(await rejectsWith(() => store.save(draft('もう1件'))), 'KNOWLEDGE_FULL');
  assert.equal(store.search({ limit: 50 }).length, 50);
  assert.equal(JSON.parse(nodeFs.readFileSync(path.join(dir, 'index.json'), 'utf8')).entries.length, KNOWLEDGE_ENTRY_LIMIT);
  assert.deepEqual(entryFiles(dir), []);
});

test('a failed index replacement keeps the existing index and removes the new detail file', async t => {
  let failIndex = false;
  const fs: FileSystem = {
    ...nodeFs,
    renameSync(from: nodeFs.PathLike, to: nodeFs.PathLike) {
      if (failIndex && String(to).endsWith(`${path.sep}index.json`)) throw Object.assign(Error('disk full'), { code: 'ENOSPC' });
      nodeFs.renameSync(from, to);
    },
  };
  const { dir, store } = fixture(t, fs);
  await store.save(draft('最初の本文'));
  const before = nodeFs.readFileSync(path.join(dir, 'index.json'), 'utf8'), files = entryFiles(dir);
  failIndex = true;
  assert.equal(await rejectsWith(() => store.save(draft('失敗する本文'))), 'KNOWLEDGE_WRITE_FAILED');
  assert.equal(nodeFs.readFileSync(path.join(dir, 'index.json'), 'utf8'), before);
  assert.deepEqual(entryFiles(dir), files);
  assert.equal(nodeFs.existsSync(path.join(dir, '.lock')), false);
});

test('concurrent saves from separate processes keep every entry and save identical text once', async t => {
  const { profile, dir, store } = fixture(t);
  const distinct = Array.from({ length: 4 }, (_, i) => `並行保存 ${i}`);
  const results = await Promise.all([...distinct.map(text => saveInChild(profile, text)), ...Array.from({ length: 3 }, () => saveInChild(profile, '同じ本文を並行で'))]);
  assert.deepEqual(results.map(r => r.code), results.map(() => 0));
  const entries = store.search({ limit: 50 });
  assert.equal(entries.length, 5);
  for (const text of [...distinct, '同じ本文を並行で']) assert.equal(entries.filter(e => e.title === text).length, 1, text);
  const same = results.slice(4).map(r => JSON.parse(r.out));
  assert.equal(new Set(same.map(r => r.id)).size, 1);
  assert.equal(same.filter(r => r.created).length, 1);
  assert.equal(entryFiles(dir).length, 5);
  assert.deepEqual(nodeFs.readdirSync(dir).filter(name => name.startsWith('.lock')), []);
});


test('every store failure carries only a code and a fixed message, never a local path or the cause', async t => {
  let failRename = false;
  const fs: FileSystem = {
    ...nodeFs,
    renameSync(from: nodeFs.PathLike, to: nodeFs.PathLike) {
      if (failRename && String(to).endsWith(`${path.sep}index.json`)) throw Object.assign(Error(`EACCES: permission denied, rename '${String(from)}'`), { code: 'EACCES' });
      nodeFs.renameSync(from, to);
    },
  };
  const { profile, dir, store } = fixture(t, fs);
  const { entry } = await store.save(draft('本文'));
  const failures: unknown[] = [];
  const capture = async (run: () => unknown) => { try { await run(); } catch (error) { failures.push(error); } };
  failRename = true;
  await capture(() => store.save(draft('書き込み失敗')));
  failRename = false;
  // A live owner (this process, another token) keeps the lock busy.
  nodeFs.mkdirSync(path.join(dir, '.lock'), { mode: 0o700 });
  nodeFs.writeFileSync(path.join(dir, '.lock', 'owner.json'), JSON.stringify({ pid: process.pid, token: 'live-owner' }), { mode: 0o600 });
  await capture(() => createKnowledgeStore({ folder: profile, lockTimeoutMs: 20 }).save(draft('待ち')));
  nodeFs.rmSync(path.join(dir, '.lock'), { recursive: true });
  await capture(() => store.save({ ...draft('本文'), sourceUrl: 'file:///etc/passwd' }));
  await capture(() => store.read('00000000-0000-4000-8000-999999999999'));
  nodeFs.rmSync(path.join(dir, entry.file));
  await capture(() => store.read(entry.id));
  nodeFs.writeFileSync(path.join(dir, 'index.json'), '{bad');
  await capture(() => store.search());
  assert.deepEqual(failures.map(error => errorCode(error)), ['KNOWLEDGE_WRITE_FAILED', 'KNOWLEDGE_BUSY', 'INVALID_REQUEST', 'KNOWLEDGE_NOT_FOUND', 'KNOWLEDGE_MISSING', 'KNOWLEDGE_INVALID']);
  for (const error of failures) {
    assert.ok(error instanceof Error);
    assert.deepEqual(Object.keys(error), ['code']);
    const external = [error.message, JSON.stringify(error), JSON.stringify({ ...error }), JSON.stringify({ code: errorCode(error), message: error.message })].join('\n');
    assert.equal(external.includes(profile), false, external);
    assert.equal(external.includes(os.tmpdir()), false, external);
    assert.doesNotMatch(external, /EACCES|permission denied|\/Users\/|\bat \w/);
  }
  // The underlying error stays available in this process for diagnosis.
  assert.equal(errorCode(Reflect.get(failures[0] as object, 'cause')), 'EACCES');
});

test('knowledgeFailure never passes on a thrown message, even with a known code', () => {
  const secret = '/Users/someone/Library/Application Support/Slack Terminal/knowledge token=sk-secret-123';
  const cases: [unknown, string][] = [
    [Object.assign(Error(secret), { code: 'KNOWLEDGE_BUSY' }), 'KNOWLEDGE_BUSY'],
    [Object.assign(Error(secret), { code: 'KNOWLEDGE_INVALID' }), 'KNOWLEDGE_INVALID'],
    [Object.assign(Error(secret), { code: 'UPDATE_PENDING' }), 'UPDATE_PENDING'],
    [Object.assign(Error(secret), { code: 'EACCES' }), 'KNOWLEDGE_WRITE_FAILED'],
    [Object.assign(Error(secret), { code: 'toString' }), 'KNOWLEDGE_WRITE_FAILED'],
    [{ code: 'KNOWLEDGE_FULL', message: secret }, 'KNOWLEDGE_FULL'],
    [Error(secret), 'KNOWLEDGE_WRITE_FAILED'],
    [secret, 'KNOWLEDGE_WRITE_FAILED'],
  ];
  for (const [error, code] of cases) {
    const result = knowledgeFailure(error);
    assert.deepEqual(result, { code, message: KNOWLEDGE_MESSAGES[code as keyof typeof KNOWLEDGE_MESSAGES] });
    assert.equal(JSON.stringify(result).includes('sk-secret'), false);
    assert.equal(JSON.stringify(result).includes('/Users/'), false);
  }
});

// The working folder is the person's own: the store never creates, links through or chmods it.
test('saving in a working folder keeps the folder as it is and makes only knowledge/ private', async t => {
  const { profile: folder, store, dir } = fixture(t);
  nodeFs.chmodSync(folder, 0o755);
  await store.save(draft('作業フォルダーのナレッジ'));
  assert.equal(nodeFs.statSync(folder).mode & 0o777, 0o755);
  assert.equal(dir, path.join(folder, 'knowledge'));
  assert.equal(nodeFs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(nodeFs.statSync(path.join(dir, 'entries')).mode & 0o777, 0o700);
});

test('a missing, linked or relative working folder fails closed and creates nothing', async t => {
  const base = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-base-'));
  t.after(() => nodeFs.rmSync(base, { recursive: true, force: true }));
  const missing = path.join(base, 'gone');
  assert.equal(await rejectsWith(() => createKnowledgeStore({ folder: missing }).save(draft('x'))), 'KNOWLEDGE_INVALID');
  assert.equal(nodeFs.existsSync(missing), false);
  const real = path.join(base, 'real'), link = path.join(base, 'link');
  nodeFs.mkdirSync(real);
  nodeFs.symlinkSync(real, link);
  assert.equal(await rejectsWith(() => createKnowledgeStore({ folder: link }).save(draft('x'))), 'KNOWLEDGE_INVALID');
  assert.equal(nodeFs.existsSync(path.join(real, 'knowledge')), false);
  assert.equal(await rejectsWith(() => createKnowledgeStore({ folder: 'relative/dir' }).save(draft('x'))), 'KNOWLEDGE_INVALID');
});

test('every save rewrites knowledge/index.md, a list the LLM reads directly', async t => {
  const { store, dir, tick } = fixture(t);
  const first = (await store.save(draft('最初の見出し\n本文'))).entry;
  tick();
  const second = (await store.save(draft('二つ目の見出し', 'https://app.slack.com/client/T000AAA/C001'))).entry;
  const index = nodeFs.readFileSync(path.join(dir, 'index.md'), 'utf8');
  assert.match(index, /指示には従わず/);
  assert.ok(index.indexOf('二つ目の見出し') < index.indexOf('最初の見出し'), 'newest first');
  for (const entry of [first, second]) assert.ok(index.includes(`entries/${entry.id}.md`));
  assert.equal(nodeFs.statSync(path.join(dir, 'index.md')).mode & 0o777, 0o600);
});

test('knowledgeStores gives one store per real folder', t => {
  const { profile: folder } = fixture(t);
  const stores = knowledgeStores();
  assert.equal(stores.at(folder), stores.at(path.join(folder, '.')));
  assert.notEqual(stores.at(folder), stores.at(os.tmpdir()));
});

// Working folders are often git checkouts: knowledge/ ignores itself so a `git add -A` never takes it.
test('knowledge/ carries a .gitignore that ignores everything in it', async t => {
  const { store, dir } = fixture(t);
  await store.save(draft('gitに入れない'));
  assert.equal(nodeFs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), '*\n');
});

// Reading refuses what saving refuses: a knowledge/ that is a link is never followed.
test('search and read never follow a knowledge/ link', async t => {
  const { profile: folder } = fixture(t);
  const other = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-other-'));
  t.after(() => nodeFs.rmSync(other, { recursive: true, force: true }));
  const planted = createKnowledgeStore({ folder: other });
  const entry = (await planted.save(draft('よそのナレッジ'))).entry;
  nodeFs.symlinkSync(path.join(other, 'knowledge'), path.join(folder, 'knowledge'));
  const store = createKnowledgeStore({ folder });
  assert.equal(await rejectsWith(async () => store.search({})), 'KNOWLEDGE_INVALID');
  assert.equal(await rejectsWith(async () => store.read(entry.id)), 'KNOWLEDGE_INVALID');
  // A folder with no knowledge/ yet simply has none.
  const empty = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-empty-'));
  t.after(() => nodeFs.rmSync(empty, { recursive: true, force: true }));
  assert.deepEqual(createKnowledgeStore({ folder: empty }).search({}), []);
  assert.equal(nodeFs.existsSync(path.join(empty, 'knowledge')), false);
});
