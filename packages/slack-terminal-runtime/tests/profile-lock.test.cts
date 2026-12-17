import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { FileSystem } from '../src/descriptor.cjs';
import { acquireProfileLock } from '../src/profile-lock.cjs';
import { acquireProfileLock as fromServiceOwner } from '../src/service-owner.cjs';

function profile(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('service-owner keeps exporting the same lock function', () => {
  assert.equal(fromServiceOwner, acquireProfileLock);
});

test('acquire writes an owner record with this pid and a token; release removes only that lock', async t => {
  const dir = profile(t), lock = path.join(dir, 'named.lock');
  const release = await acquireProfileLock({ profile: dir, name: 'named.lock', timeoutMs: 50 });
  const owner = JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8'));
  assert.equal(owner.pid, process.pid);
  assert.match(owner.token, /^[0-9a-f-]{36}$/);
  await release();
  assert.equal(fs.existsSync(lock), false);
});

test('L7: release leaves a lock whose owner record now names another token', async t => {
  const dir = profile(t), lock = path.join(dir, 'named.lock');
  const release = await acquireProfileLock({ profile: dir, name: 'named.lock', timeoutMs: 50 });
  const replacement = JSON.stringify({ pid: process.pid, token: 'another-owner' });
  fs.writeFileSync(path.join(lock, 'owner.json'), replacement, { mode: 0o600 });
  await release();
  assert.equal(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8'), replacement);
  assert.equal(fs.existsSync(path.join(lock, 'reclaim')), false);
});

test('L8: release does not remove the lock while a reclaim is in progress and gives up as locked', async t => {
  const dir = profile(t), lock = path.join(dir, 'named.lock');
  const release = await acquireProfileLock({ profile: dir, name: 'named.lock', timeoutMs: 50 });
  fs.mkdirSync(path.join(lock, 'reclaim'), { mode: 0o700 });
  await assert.rejects(release(), { code: 'PROFILE_LOCKED' });
  assert.equal(fs.existsSync(path.join(lock, 'owner.json')), true);
  assert.equal(fs.existsSync(path.join(lock, 'reclaim')), true);
});

// The pid of a process that has exited (ESRCH when signalled).
const deadPid = (): number => Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout);
const writeOwner = (lock: string, owner: object) => {
  fs.mkdirSync(lock, { mode: 0o700 });
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify(owner), { mode: 0o600 });
};
const isUnder = (file: fs.PathLike | number, lock: string) => typeof file !== 'number' && (String(file) === lock || String(file).startsWith(lock + '.'));

// Stress diagnosis (2026-12-17): the release removed `.lock` in place (contents first, then the
// folder). A waiting contender created `.lock/reclaim` in between, the final rmdir failed, and an
// empty owner-less `.lock` stayed behind, so every later acquire timed out as PROFILE_LOCKED.
test('R1: a contender entering the lock while it is released cannot strand an owner-less lock', async t => {
  const dir = profile(t), lock = path.join(dir, 'named.lock'), marker = path.join(lock, 'reclaim');
  let entered = false;
  const injected: FileSystem = {
    ...fs,
    rmSync(target: fs.PathLike, options?: fs.RmOptions) {
      if (!isUnder(target, lock)) return fs.rmSync(target, options);
      // What a recursive remove does: contents first, then the folder itself.
      for (const name of fs.readdirSync(target)) fs.rmSync(path.join(String(target), name), { recursive: true, force: true });
      // A contender takes the reclaim marker at the lock name right now, if the name still exists.
      try { fs.mkdirSync(marker, { mode: 0o700 }); entered = true; } catch {}
      try { fs.rmdirSync(target); }
      finally {
        // The contender finds no owner record, so it gives its marker back.
        if (entered) fs.rmdirSync(marker);
      }
    },
  };
  const release = await acquireProfileLock({ profile: dir, name: 'named.lock', timeoutMs: 50, fs: injected });
  await release().catch(() => {});
  const next = await acquireProfileLock({ profile: dir, name: 'named.lock', timeoutMs: 50 });
  await next();
  assert.equal(fs.existsSync(lock), false);
});

// Stress diagnosis: macOS fails mkdir with EINVAL when the folder it goes into is being removed.
test('R2: a transient error creating the reclaim marker is retried, not thrown', async t => {
  const dir = profile(t), lock = path.join(dir, 'named.lock'), marker = path.join(lock, 'reclaim');
  writeOwner(lock, { pid: deadPid(), token: 'dead-owner' });
  let failed = false;
  const transient = (file: fs.PathLike) => {
    if (!failed && String(file) === marker) { failed = true; throw Object.assign(Error('invalid argument'), { code: 'EINVAL' }); }
  };
  const injected: FileSystem = {
    ...fs,
    mkdirSync: ((file: fs.PathLike, options?: fs.MakeDirectoryOptions) => { transient(file); return fs.mkdirSync(file, options); }) as typeof fs.mkdirSync,
    openSync: ((file: fs.PathLike, flags: fs.OpenMode = 'r', mode?: fs.Mode) => { transient(file); return fs.openSync(file, flags, mode); }) as typeof fs.openSync,
    linkSync: ((existing: fs.PathLike, file: fs.PathLike) => { transient(file); return fs.linkSync(existing, file); }) as typeof fs.linkSync,
  };
  const release = await acquireProfileLock({ profile: dir, name: 'named.lock', timeoutMs: 200, fs: injected });
  assert.equal(failed, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8')).pid, process.pid);
  await release();
});

// A marker created through a path resolved just before the lock was moved aside lands in the
// retired folder. Its creator must notice it does not hold the live lock's marker.
test('R3: a reclaim marker that landed outside the live lock never lets a second reclaimer act', async t => {
  const dir = profile(t), lock = path.join(dir, 'named.lock'), marker = path.join(lock, 'reclaim');
  writeOwner(lock, { pid: deadPid(), token: 'dead-owner' });
  // Another reclaimer holds the live lock's marker and is still working.
  fs.mkdirSync(marker, { mode: 0o700 });
  const decoy = path.join(dir, 'named.lock.reclaimed.decoy');
  fs.mkdirSync(decoy, { mode: 0o700 });
  let redirected = false;
  const elsewhere = (file: fs.PathLike): fs.PathLike => {
    if (!redirected && String(file) === marker) { redirected = true; return path.join(decoy, 'reclaim'); }
    return file;
  };
  const injected: FileSystem = {
    ...fs,
    mkdirSync: ((file: fs.PathLike, options?: fs.MakeDirectoryOptions) => fs.mkdirSync(elsewhere(file), options)) as typeof fs.mkdirSync,
    openSync: ((file: fs.PathLike, flags: fs.OpenMode = 'r', mode?: fs.Mode) => fs.openSync(elsewhere(file), flags, mode)) as typeof fs.openSync,
    linkSync: ((existing: fs.PathLike, file: fs.PathLike) => fs.linkSync(existing, elsewhere(file))) as typeof fs.linkSync,
  };
  await assert.rejects(acquireProfileLock({ profile: dir, name: 'named.lock', timeoutMs: 50, fs: injected }), { code: 'PROFILE_LOCKED' });
  assert.equal(redirected, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8')).token, 'dead-owner');
  assert.equal(fs.statSync(marker).isDirectory(), true);
});

test('R4: when the owner record cannot be written, a contender inside the new lock does not strand it', async t => {
  const dir = profile(t), lock = path.join(dir, 'named.lock'), marker = path.join(lock, 'reclaim');
  let failed = false;
  const injected: FileSystem = {
    ...fs,
    writeFileSync: ((file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
      if (!failed && String(file).startsWith(path.join(lock, 'owner.json'))) {
        failed = true;
        // A contender is inspecting the new lock and gives its marker back shortly.
        fs.mkdirSync(marker, { mode: 0o700 });
        setTimeout(() => fs.rmSync(marker, { recursive: true, force: true }), 20);
        throw Object.assign(Error('io'), { code: 'EIO' });
      }
      return fs.writeFileSync(file, data, options);
    }) as typeof fs.writeFileSync,
  };
  await assert.rejects(acquireProfileLock({ profile: dir, name: 'named.lock', timeoutMs: 200, fs: injected }), { code: 'EIO' });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(fs.existsSync(lock), false);
  const next = await acquireProfileLock({ profile: dir, name: 'named.lock', timeoutMs: 50 });
  await next();
});

// Review finding 1: a release whose rename fails must not leave its marker in the live lock.
test('R5: a failed release gives the marker back, so the lock is reclaimed once its owner exits', async t => {
  const dir = profile(t), lock = path.join(dir, 'named.lock'), marker = path.join(lock, 'reclaim');
  const injected: FileSystem = {
    ...fs,
    renameSync(from: fs.PathLike, to: fs.PathLike) {
      if (String(to).includes('.released.')) throw Object.assign(Error('io'), { code: 'EIO' });
      fs.renameSync(from, to);
    },
  };
  const release = await acquireProfileLock({ profile: dir, name: 'named.lock', timeoutMs: 50, fs: injected });
  await assert.rejects(release(), { code: 'EIO' });
  assert.equal(fs.existsSync(marker), false);
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: deadPid(), token: 'exited' }), { mode: 0o600 });
  const next = await acquireProfileLock({ profile: dir, name: 'named.lock', timeoutMs: 50 });
  await next();
  assert.equal(fs.existsSync(lock), false);
});

// Review finding 3: a transient stat error after creating the marker must not strand it.
test('R6: a transient error checking a new marker is retried and the marker is never left behind', async t => {
  for (const call of ['lstatSync', 'fstatSync'] as const) {
    const dir = profile(t), lock = path.join(dir, 'named.lock'), marker = path.join(lock, 'reclaim');
    writeOwner(lock, { pid: deadPid(), token: 'dead-owner' });
    let failed = false;
    const once = () => { if (!failed) { failed = true; throw Object.assign(Error('io'), { code: 'EIO' }); } };
    const injected: FileSystem = call === 'lstatSync'
      ? { ...fs, lstatSync: ((file: fs.PathLike, options?: fs.StatSyncOptions) => { if (String(file) === marker) once(); return fs.lstatSync(file, options); }) as typeof fs.lstatSync }
      : { ...fs, fstatSync: ((fd: number, options?: fs.StatSyncOptions) => { once(); return fs.fstatSync(fd, options); }) as typeof fs.fstatSync };
    const release = await acquireProfileLock({ profile: dir, name: 'named.lock', timeoutMs: 100, fs: injected });
    assert.equal(failed, true, call);
    assert.equal(JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8')).pid, process.pid, call);
    assert.equal(fs.existsSync(marker), false, call);
    await release();
  }
});

test('R6b: a marker check that keeps failing gives up after three tries and fails closed, keeping the lock', async t => {
  const dir = profile(t), lock = path.join(dir, 'named.lock'), marker = path.join(lock, 'reclaim');
  writeOwner(lock, { pid: deadPid(), token: 'dead-owner' });
  let attempts = 0;
  const injected: FileSystem = {
    ...fs,
    lstatSync: ((file: fs.PathLike, options?: fs.StatSyncOptions) => {
      if (String(file) === marker) { attempts++; throw Object.assign(Error('io'), { code: 'EIO' }); }
      return fs.lstatSync(file, options);
    }) as typeof fs.lstatSync,
  };
  await assert.rejects(acquireProfileLock({ profile: dir, name: 'named.lock', timeoutMs: 50, fs: injected }), { code: 'EIO' });
  assert.equal(attempts, 3);
  assert.deepEqual(fs.readdirSync(lock).sort(), ['owner.json', 'reclaim']);
});

// Review finding 2 (fail closed by design): a marker left by a process that crashed while holding
// it is never removed; the lock stays busy until someone removes it by hand.
test('R7: a marker left by a crashed process keeps the lock closed and untouched', async t => {
  const dir = profile(t), lock = path.join(dir, 'named.lock'), marker = path.join(lock, 'reclaim');
  writeOwner(lock, { pid: deadPid(), token: 'dead-owner' });
  fs.writeFileSync(marker, '', { mode: 0o600 });
  await assert.rejects(acquireProfileLock({ profile: dir, name: 'named.lock', timeoutMs: 30 }), { code: 'PROFILE_LOCKED' });
  assert.deepEqual(fs.readdirSync(lock).sort(), ['owner.json', 'reclaim']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8')).token, 'dead-owner');
});

// Review finding 4 (fail closed by design): a new lock whose owner record could not be written and
// whose folder cannot be emptied stays, and is never reclaimed or removed by anyone.
test('R8: a new lock that cannot be cleaned up after a failed owner write stays closed', async t => {
  const dir = profile(t), lock = path.join(dir, 'named.lock');
  const injected: FileSystem = {
    ...fs,
    renameSync(from: fs.PathLike, to: fs.PathLike) {
      if (String(to) === path.join(lock, 'owner.json')) throw Object.assign(Error('io'), { code: 'EIO' });
      fs.renameSync(from, to);
    },
    unlinkSync(file: fs.PathLike) {
      if (String(file).startsWith(path.join(lock, 'owner.json.'))) throw Object.assign(Error('io'), { code: 'EIO' });
      fs.unlinkSync(file);
    },
  };
  await assert.rejects(acquireProfileLock({ profile: dir, name: 'named.lock', timeoutMs: 30, fs: injected }), { code: 'EIO' });
  const left = fs.readdirSync(lock);
  assert.equal(left.length, 1);
  await assert.rejects(acquireProfileLock({ profile: dir, name: 'named.lock', timeoutMs: 30 }), { code: 'PROFILE_LOCKED' });
  assert.deepEqual(fs.readdirSync(lock), left);
});

test('a lock without an owner record is never taken over', async t => {
  const dir = profile(t), lock = path.join(dir, 'named.lock');
  fs.mkdirSync(lock, { mode: 0o700 });
  await assert.rejects(acquireProfileLock({ profile: dir, name: 'named.lock', timeoutMs: 50 }), { code: 'PROFILE_LOCKED' });
  assert.deepEqual(fs.readdirSync(lock), []);
});

// A marker records its holder ({pid, token}) the moment it appears. A holder that exited can no
// longer give it back, so its marker is broken once, by whoever first creates `reclaim.break.<token>`.
const holder = (pid: number, token: string = randomUUID()) => JSON.stringify({ v: 1, pid, token });
const leftovers = (dir: string) => fs.readdirSync(dir).filter(name => name.startsWith('named.lock'));

test('R9: a marker whose holder exited is broken; the dead lock is then reclaimed and nothing is left', async t => {
  const dir = profile(t), lock = path.join(dir, 'named.lock'), marker = path.join(lock, 'reclaim');
  writeOwner(lock, { pid: deadPid(), token: 'dead-owner' });
  fs.writeFileSync(marker, holder(deadPid()), { mode: 0o600 });
  const release = await acquireProfileLock({ profile: dir, name: 'named.lock', timeoutMs: 200 });
  assert.equal(JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8')).pid, process.pid);
  assert.deepEqual(fs.readdirSync(lock), ['owner.json']);
  await release();
  assert.deepEqual(leftovers(dir), []);
});

test('R10: a marker whose holder is alive or cannot be signalled is never broken', async t => {
  for (const pid of [process.pid, 1]) {
    const dir = profile(t), lock = path.join(dir, 'named.lock'), marker = path.join(lock, 'reclaim'), record = holder(pid);
    writeOwner(lock, { pid: deadPid(), token: 'dead-owner' });
    fs.writeFileSync(marker, record, { mode: 0o600 });
    await assert.rejects(acquireProfileLock({ profile: dir, name: 'named.lock', timeoutMs: 30 }), { code: 'PROFILE_LOCKED' }, String(pid));
    assert.deepEqual(fs.readdirSync(lock).sort(), ['owner.json', 'reclaim'], String(pid));
    assert.equal(fs.readFileSync(marker, 'utf8'), record, String(pid));
  }
});

test('R11: a dead marker someone else already started breaking is left to them (and fails closed if they crashed)', async t => {
  const dir = profile(t), lock = path.join(dir, 'named.lock'), marker = path.join(lock, 'reclaim'), token = randomUUID();
  writeOwner(lock, { pid: deadPid(), token: 'dead-owner' });
  fs.writeFileSync(marker, holder(deadPid(), token), { mode: 0o600 });
  fs.writeFileSync(path.join(lock, `reclaim.break.${token}`), '', { mode: 0o600 });
  await assert.rejects(acquireProfileLock({ profile: dir, name: 'named.lock', timeoutMs: 30 }), { code: 'PROFILE_LOCKED' });
  assert.equal(JSON.parse(fs.readFileSync(marker, 'utf8')).token, token);
  assert.deepEqual(fs.readdirSync(lock).sort(), ['owner.json', 'reclaim', `reclaim.break.${token}`]);
});

test('R12: a breaker whose dead marker was replaced by a live one before it acted leaves the new marker', async t => {
  const dir = profile(t), lock = path.join(dir, 'named.lock'), marker = path.join(lock, 'reclaim'), token = randomUUID();
  writeOwner(lock, { pid: deadPid(), token: 'dead-owner' });
  fs.writeFileSync(marker, holder(deadPid(), token), { mode: 0o600 });
  const live = holder(process.pid);
  let swapped = false;
  const injected: FileSystem = {
    ...fs,
    openSync: ((file: fs.PathLike, flags: fs.OpenMode = 'r', mode?: fs.Mode) => {
      // Between reading the dead marker and taking the right to break it, another breaker removed
      // it and a live process took a new marker.
      if (!swapped && String(file) === path.join(lock, `reclaim.break.${token}`)) {
        swapped = true;
        fs.unlinkSync(marker);
        fs.writeFileSync(marker, live, { mode: 0o600 });
      }
      return fs.openSync(file, flags, mode);
    }) as typeof fs.openSync,
  };
  await assert.rejects(acquireProfileLock({ profile: dir, name: 'named.lock', timeoutMs: 30, fs: injected }), { code: 'PROFILE_LOCKED' });
  assert.equal(swapped, true);
  assert.equal(fs.readFileSync(marker, 'utf8'), live);
  assert.equal(JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8')).token, 'dead-owner');
});

// Only a marker of a known-compatible version is ever broken: v1 with a positive integer pid and a
// UUID token. Extra fields in a v1 marker carry no meaning by contract; any other version, a missing
// version, wrong types or an unreadable marker is ambiguous and keeps the lock closed.
test('R13: a dead v1 marker with extra fields is broken; markers of unknown or ambiguous shape never are', async t => {
  const brokenDir = profile(t), brokenLock = path.join(brokenDir, 'named.lock');
  writeOwner(brokenLock, { pid: deadPid(), token: 'dead-owner' });
  fs.writeFileSync(path.join(brokenLock, 'reclaim'), JSON.stringify({ v: 1, pid: deadPid(), token: randomUUID(), note: 'later field' }), { mode: 0o600 });
  const release = await acquireProfileLock({ profile: brokenDir, name: 'named.lock', timeoutMs: 200 });
  assert.equal(JSON.parse(fs.readFileSync(path.join(brokenLock, 'owner.json'), 'utf8')).pid, process.pid);
  await release();
  const dead = deadPid(), token = randomUUID();
  for (const record of [
    JSON.stringify({ pid: dead, token }),
    JSON.stringify({ v: 2, pid: dead, token }),
    JSON.stringify({ v: '1', pid: dead, token }),
    JSON.stringify({ v: 1, pid: String(dead), token }),
    JSON.stringify({ v: 1, pid: dead, token: 'not-a-uuid' }),
    JSON.stringify([1, dead, token]),
    '{"v":1,',
  ]) {
    const dir = profile(t), lock = path.join(dir, 'named.lock'), marker = path.join(lock, 'reclaim');
    writeOwner(lock, { pid: deadPid(), token: 'dead-owner' });
    fs.writeFileSync(marker, record, { mode: 0o600 });
    await assert.rejects(acquireProfileLock({ profile: dir, name: 'named.lock', timeoutMs: 30 }), { code: 'PROFILE_LOCKED' }, record);
    assert.equal(fs.readFileSync(marker, 'utf8'), record, record);
    assert.deepEqual(fs.readdirSync(lock).sort(), ['owner.json', 'reclaim'], record);
  }
});

// The owner record keeps the released {pid, token} shape exactly; anything else is ambiguous.
test('R14: an owner record of another shape is never reclaimed, even when its pid exited', async t => {
  const dead = deadPid();
  for (const owner of [{ pid: dead, token: 'dead-owner', v: 2 }, { pid: dead, token: 7 }, { pid: dead }]) {
    const dir = profile(t), lock = path.join(dir, 'named.lock'), record = JSON.stringify(owner);
    fs.mkdirSync(lock, { mode: 0o700 });
    fs.writeFileSync(path.join(lock, 'owner.json'), record, { mode: 0o600 });
    await assert.rejects(acquireProfileLock({ profile: dir, name: 'named.lock', timeoutMs: 30 }), { code: 'PROFILE_LOCKED' }, record);
    assert.equal(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8'), record, record);
    assert.deepEqual(fs.readdirSync(lock), ['owner.json'], record);
  }
});

// Released versions delete a lock folder in place (contents, then the folder). A contender must add
// nothing to the folder but the marker itself, or that delete fails and leaves an owner-less lock.
test('R15: a contender creates nothing inside the lock folder except the reclaim marker', async t => {
  const dir = profile(t), lock = path.join(dir, 'named.lock');
  writeOwner(lock, { pid: process.pid, token: 'live-owner' });
  const created: string[] = [];
  const note = (file: fs.PathLike) => { if (String(file).startsWith(lock + path.sep)) created.push(path.relative(lock, String(file))); };
  const injected: FileSystem = {
    ...fs,
    openSync: ((file: fs.PathLike, flags: fs.OpenMode = 'r', mode?: fs.Mode) => { if (String(flags).includes('w')) note(file); return fs.openSync(file, flags, mode); }) as typeof fs.openSync,
    writeFileSync: ((file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => { if (typeof file !== 'number') note(file); return fs.writeFileSync(file, data, options); }) as typeof fs.writeFileSync,
    linkSync: ((existing: fs.PathLike, file: fs.PathLike) => { note(file); return fs.linkSync(existing, file); }) as typeof fs.linkSync,
    mkdirSync: ((file: fs.PathLike, options?: fs.MakeDirectoryOptions) => { note(file); return fs.mkdirSync(file, options); }) as typeof fs.mkdirSync,
  };
  await assert.rejects(acquireProfileLock({ profile: dir, name: 'named.lock', timeoutMs: 30, fs: injected }), { code: 'PROFILE_LOCKED' });
  assert.ok(created.length > 0);
  assert.deepEqual([...new Set(created)], ['reclaim']);
  assert.deepEqual(fs.readdirSync(lock), ['owner.json']);
  assert.deepEqual(fs.readdirSync(dir).filter(name => name !== 'named.lock'), []);
});

// A released version's in-place delete can remove the marker under its holder; giving it back then
// finds nothing, which is not an error: the contender keeps waiting.
test('R16: a held marker that someone else removed is treated as given back', async t => {
  const dir = profile(t), lock = path.join(dir, 'named.lock'), marker = path.join(lock, 'reclaim');
  writeOwner(lock, { pid: process.pid, token: 'live-owner' });
  let removed = false;
  const injected: FileSystem = {
    ...fs,
    // The holder checks owner.json (lstat first) while holding the marker.
    lstatSync: ((file: fs.PathLike, options?: fs.StatSyncOptions) => {
      if (!removed && String(file) === path.join(lock, 'owner.json') && fs.existsSync(marker)) { removed = true; fs.unlinkSync(marker); }
      return fs.lstatSync(file, options);
    }) as typeof fs.lstatSync,
  };
  await assert.rejects(acquireProfileLock({ profile: dir, name: 'named.lock', timeoutMs: 30, fs: injected }), { code: 'PROFILE_LOCKED' });
  assert.equal(removed, true);
  assert.deepEqual(fs.readdirSync(lock), ['owner.json']);
});

// The installer backs up every regular file in the profile root while it holds service-running.lock
// and skips folders. A contender must create no file directly beside the lock folder, or the backup
// copies its temporary file or fails when that file disappears mid-copy.
test('R17: a contender creates no file directly in the folder that holds the lock', async t => {
  const dir = profile(t), lock = path.join(dir, 'named.lock');
  writeOwner(lock, { pid: process.pid, token: 'live-owner' });
  const files: string[] = [];
  const note = (file: fs.PathLike) => { if (path.dirname(String(file)) === dir) files.push(path.basename(String(file))); };
  const injected: FileSystem = {
    ...fs,
    openSync: ((file: fs.PathLike, flags: fs.OpenMode = 'r', mode?: fs.Mode) => { if (String(flags).includes('w')) note(file); return fs.openSync(file, flags, mode); }) as typeof fs.openSync,
    writeFileSync: ((file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => { if (typeof file !== 'number') note(file); return fs.writeFileSync(file, data, options); }) as typeof fs.writeFileSync,
    linkSync: ((existing: fs.PathLike, file: fs.PathLike) => { note(file); return fs.linkSync(existing, file); }) as typeof fs.linkSync,
  };
  await assert.rejects(acquireProfileLock({ profile: dir, name: 'named.lock', timeoutMs: 30, fs: injected }), { code: 'PROFILE_LOCKED' });
  assert.deepEqual(files, []);
  assert.deepEqual(fs.readdirSync(dir), ['named.lock']);
});
