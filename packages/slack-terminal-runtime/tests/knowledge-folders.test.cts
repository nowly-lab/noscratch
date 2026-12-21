import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { findKnowledgeFolders } from '../src/knowledge-folders.cjs';

function root(t: TestContext, files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-folders-'));
  t.after(() => { fs.chmodSync(dir, 0o700); fs.rmSync(dir, { recursive: true, force: true }); });
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

test('lists every knowledge folder and the files below it, whatever .gitignore says', t => {
  const dir = root(t, {
    'knowledge/.gitignore': '*\n', 'knowledge/index.md': '# list', 'knowledge/entries/a.md': 'a', 'knowledge/own/b.md': 'b',
    'app/knowledge/c.txt': 'c', 'src/x.ts': 'export {}', 'README.md': 'r',
  });
  assert.deepEqual(findKnowledgeFolders(dir), {
    folders: [
      { path: 'app/knowledge', files: ['app/knowledge/c.txt'] },
      { path: 'knowledge', files: ['knowledge/entries/a.md', 'knowledge/index.md', 'knowledge/own/b.md'] },
    ],
    truncated: false,
  });
});

test('a folder named Knowledge counts, and a knowledge folder inside another is part of the outer one', t => {
  const dir = root(t, { 'Docs/Knowledge/a.md': 'a', 'knowledge/team/knowledge/b.md': 'b' });
  assert.deepEqual(findKnowledgeFolders(dir).folders, [
    { path: 'Docs/Knowledge', files: ['Docs/Knowledge/a.md'] },
    { path: 'knowledge', files: ['knowledge/team/knowledge/b.md'] },
  ]);
});

test('skips hidden entries, node_modules and symbolic links', t => {
  const outside = root(t, { 'knowledge/secret.md': 's' });
  const dir = root(t, {
    '.cache/knowledge/x.md': 'x', 'node_modules/p/knowledge/y.md': 'y', 'knowledge/.lock': '', 'knowledge/.hidden/z.md': 'z', 'knowledge/ok.md': 'ok',
  });
  fs.symlinkSync(path.join(outside, 'knowledge'), path.join(dir, 'linked'));
  fs.symlinkSync(path.join(outside, 'knowledge', 'secret.md'), path.join(dir, 'knowledge', 'link.md'));
  assert.deepEqual(findKnowledgeFolders(dir), { folders: [{ path: 'knowledge', files: ['knowledge/ok.md'] }], truncated: false });
});

test('stops at the limits and says the list is partial', t => {
  const dir = root(t, { 'knowledge/a.md': 'a', 'knowledge/b.md': 'b', 'knowledge/c.md': 'c' });
  assert.deepEqual(findKnowledgeFolders(dir, { maxFiles: 2 }), { folders: [{ path: 'knowledge', files: ['knowledge/a.md', 'knowledge/b.md'] }], truncated: true });
  const wide = root(t, Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`src/f${i}.ts`, ''])));
  assert.equal(findKnowledgeFolders(wide, { maxVisited: 5 }).truncated, true);
  const deep = root(t, { 'a/b/c/knowledge/d.md': 'd' });
  assert.deepEqual(findKnowledgeFolders(deep, { maxDepth: 2 }), { folders: [], truncated: false });
  const many = root(t, { 'a/knowledge/1.md': '', 'b/knowledge/2.md': '' });
  assert.deepEqual(findKnowledgeFolders(many, { maxFolders: 1 }), { folders: [{ path: 'a/knowledge', files: ['a/knowledge/1.md'] }], truncated: true });
});

test('an unreadable folder is skipped and the rest is still listed', t => {
  if (process.getuid?.() === 0) return t.skip('root reads everything');
  const dir = root(t, { 'locked/knowledge/a.md': 'a', 'knowledge/b.md': 'b' });
  fs.chmodSync(path.join(dir, 'locked'), 0o000);
  try { assert.deepEqual(findKnowledgeFolders(dir).folders, [{ path: 'knowledge', files: ['knowledge/b.md'] }]); }
  finally { fs.chmodSync(path.join(dir, 'locked'), 0o700); }
});

test('no knowledge folder, or no readable root, gives an empty list', t => {
  const dir = root(t, { 'src/x.ts': '' });
  assert.deepEqual(findKnowledgeFolders(dir), { folders: [], truncated: false });
  assert.deepEqual(findKnowledgeFolders(path.join(dir, 'missing')), { folders: [], truncated: false });
});

test('a shallow knowledge folder is found before a large sibling folder uses up the walk', t => {
  const dir = root(t, { 'knowledge/a.md': 'a', ...Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`apps/gen/f${i}.ts`, ''])) });
  const list = findKnowledgeFolders(dir, { maxVisited: 10 });
  assert.deepEqual(list.folders, [{ path: 'knowledge', files: ['knowledge/a.md'] }]);
  assert.equal(list.truncated, true);
});

test('a deep folder outside the knowledge folders does not mark the list partial', t => {
  const dir = root(t, { 'knowledge/a.md': 'a', 'a/b/c/d/e.ts': '' });
  assert.deepEqual(findKnowledgeFolders(dir, { maxDepth: 2 }), { folders: [{ path: 'knowledge', files: ['knowledge/a.md'] }], truncated: false });
  const inside = root(t, { 'knowledge/x/y/z.md': 'z', 'knowledge/a.md': 'a' });
  assert.deepEqual(findKnowledgeFolders(inside, { maxDepth: 2 }), { folders: [{ path: 'knowledge', files: ['knowledge/a.md'] }], truncated: true });
});
