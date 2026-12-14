import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { goneDirectory, resolveReplyFolder } from '../src/reply-folder.cjs';

function roots(t: TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reply-folder-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const preference = path.join(dir, 'preference'), saved = path.join(dir, 'saved');
  const managedRoot = path.join(dir, 'managed'), temporaryRoot = path.join(dir, 'temporary');
  fs.mkdirSync(preference); fs.mkdirSync(saved); fs.mkdirSync(managedRoot, { mode: 0o700 });
  return { dir, preference, saved, managedRoot, temporaryRoot };
}
const input = (r: ReturnType<typeof roots>, change: Partial<Parameters<typeof resolveReplyFolder>[0]> = {}) => ({
  preference: r.preference, saved: r.saved, managedRoot: r.managedRoot, temporaryRoot: r.temporaryRoot,
  provider: 'slack' as const, workspaceId: 'T000001', ...change,
});

test('preference wins when it exists', t => {
  const r = roots(t);
  assert.deepEqual(resolveReplyFolder(input(r)), { path: r.preference, source: 'preference' });
});

test('missing preference falls to saved', t => {
  const r = roots(t);
  fs.rmdirSync(r.preference);
  assert.deepEqual(resolveReplyFolder(input(r)), { path: r.saved, source: 'saved' });
});

test('nothing set uses managed', t => {
  const r = roots(t);
  const folder = resolveReplyFolder(input(r, { preference: null, saved: null }));
  assert.deepEqual(folder, { path: path.join(r.managedRoot, 'slack', 'T000001'), source: 'managed' });
  assert.equal(fs.statSync(folder.path).mode & 0o777, 0o700);
});

test('gone folders use managed without throwing', t => {
  const r = roots(t);
  fs.rmdirSync(r.preference); fs.rmdirSync(r.saved);
  assert.equal(resolveReplyFolder(input(r)).source, 'managed');
  // A second call reuses the folder the first one created.
  assert.equal(resolveReplyFolder(input(r)).path, path.join(r.managedRoot, 'slack', 'T000001'));
});

test('unusable managed root uses temporary', t => {
  const r = roots(t);
  fs.rmdirSync(r.managedRoot);
  fs.writeFileSync(r.managedRoot, 'not a directory');
  const folder = resolveReplyFolder(input(r, { preference: null, saved: null, provider: 'chatwork', workspaceId: 'CW1' }));
  assert.deepEqual(folder, { path: path.join(r.temporaryRoot, 'chatwork', 'CW1'), source: 'temporary' });
  assert.equal(fs.statSync(r.temporaryRoot).mode & 0o777, 0o700);
});

test('a removed managed root is created again', t => {
  const r = roots(t);
  fs.rmdirSync(r.managedRoot);
  assert.equal(resolveReplyFolder(input(r, { preference: null, saved: null })).source, 'managed');
});

test('empty managed root uses temporary', t => {
  const r = roots(t);
  assert.equal(resolveReplyFolder(input(r, { preference: null, saved: null, managedRoot: '' })).source, 'temporary');
});

test('symlinked managed workspace is not followed', t => {
  const r = roots(t);
  const outside = path.join(r.dir, 'outside');
  fs.mkdirSync(outside);
  fs.mkdirSync(path.join(r.managedRoot, 'slack'));
  fs.symlinkSync(outside, path.join(r.managedRoot, 'slack', 'T000001'));
  const folder = resolveReplyFolder(input(r, { preference: null, saved: null }));
  assert.equal(folder.source, 'temporary');
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('symlinked temporary root is not followed', t => {
  const r = roots(t);
  const outside = path.join(r.dir, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, r.temporaryRoot);
  fs.rmdirSync(r.managedRoot);
  fs.writeFileSync(r.managedRoot, 'x');
  assert.throws(() => resolveReplyFolder(input(r, { preference: null, saved: null })));
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('both roots unusable throws', t => {
  const r = roots(t);
  fs.rmdirSync(r.managedRoot);
  fs.writeFileSync(r.managedRoot, 'x');
  fs.writeFileSync(r.temporaryRoot, 'x');
  assert.throws(() => resolveReplyFolder(input(r, { preference: null, saved: null })), /作業フォルダー/);
});

test('a temporary root other users can write to is not used', t => {
  const r = roots(t);
  fs.rmdirSync(r.managedRoot);
  fs.writeFileSync(r.managedRoot, 'x');
  fs.mkdirSync(r.temporaryRoot);
  fs.chmodSync(r.temporaryRoot, 0o777);
  assert.throws(() => resolveReplyFolder(input(r, { preference: null, saved: null })), (error: Error & { code?: string }) => error.code === 'DIRECTORY');
  assert.deepEqual(fs.readdirSync(r.temporaryRoot), []);
});

test('a pre-existing workspace folder other users can write to is not used', t => {
  const r = roots(t);
  fs.mkdirSync(path.join(r.managedRoot, 'slack'), { mode: 0o700 });
  fs.mkdirSync(path.join(r.managedRoot, 'slack', 'T000001'));
  fs.chmodSync(path.join(r.managedRoot, 'slack', 'T000001'), 0o777);
  assert.equal(resolveReplyFolder(input(r, { preference: null, saved: null })).source, 'temporary');
});

test('a managed root that is a symbolic link to a directory is followed', t => {
  const r = roots(t);
  const moved = path.join(r.dir, 'moved');
  fs.renameSync(r.managedRoot, moved);
  fs.symlinkSync(moved, r.managedRoot);
  const folder = resolveReplyFolder(input(r, { preference: null, saved: null }));
  assert.deepEqual(folder, { path: path.join(moved, 'slack', 'T000001'), source: 'managed' });
});

test('goneDirectory is true only for a missing path, not an unmounted volume or a permission error', t => {
  const r = roots(t);
  assert.equal(goneDirectory(path.join(r.dir, 'missing')), true);
  assert.equal(goneDirectory(r.preference), false);
  assert.equal(goneDirectory('/Volumes/noscratch-not-mounted-volume/work'), false);
  assert.equal(goneDirectory(null), false);
});
