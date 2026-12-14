// Black-box tests for the npx launcher (`npx -y github:nowly-lab/noscratch`, bin/noscratch-dev.mjs).
// Each test runs the bin with Node against a local bare repository passed as --repo, with a fake
// `npx` first on PATH that records its cwd and arguments, so nothing is downloaded or installed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const bin = path.resolve(import.meta.dirname, '../bin/noscratch-dev.mjs');
const PNPM = 'pnpm@10.34.9';
// The user's global git configuration (signing, hooks, insteadOf) must not change the fixture.
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

type Fixture = { root: string; bare: string; seed: string; work: string; home: string; log: string; fakeBin: string };

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8', env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commit(seed: string, message: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(seed, name), content);
  git(seed, 'add', '-A');
  git(seed, 'commit', '-qm', message);
  git(seed, 'push', '-q', 'origin', 'HEAD');
}

const roots: string[] = [];
process.on('exit', () => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function fixture(packageManager: string = PNPM): Fixture {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'noscratch-npx-')));
  roots.push(root);
  const bare = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  const work = path.join(root, 'work');
  const home = path.join(root, 'home');
  const fakeBin = path.join(root, 'fake-bin');
  const log = path.join(root, 'npx.log');
  fs.mkdirSync(work);
  fs.mkdirSync(home);
  fs.mkdirSync(fakeBin);
  git(root, 'init', '-q', '--bare', bare);
  git(root, 'clone', '-q', bare, seed);
  commit(seed, 'first', { 'package.json': JSON.stringify({ name: 'noscratch', packageManager }) });
  git(seed, 'checkout', '-qb', 'feature');
  commit(seed, 'feature', { 'feature.txt': 'feature\n' });
  git(seed, 'checkout', '-q', 'main');
  // The fake npx records "<cwd>\t<args>" and exits with FAKE_NPX_DEV_EXIT for `pnpm dev`.
  fs.writeFileSync(
    path.join(fakeBin, 'npx'),
    `#!/bin/sh\nprintf '%s\\t%s\\n' "$PWD" "$*" >> "${log}"\ncase "$*" in *" dev"*) exit \${FAKE_NPX_DEV_EXIT:-0};; esac\nexit 0\n`,
    { mode: 0o755 },
  );
  return { root, bare, seed, work, home, log, fakeBin };
}

function run(f: Fixture, args: string[], env: Record<string, string> = {}, node: string = process.execPath) {
  return spawnSync(node, [bin, '--repo', `file://${f.bare}`, ...args], {
    cwd: f.work,
    encoding: 'utf8',
    env: { ...gitEnv, HOME: f.home, PATH: `${f.fakeBin}${path.delimiter}${process.env.PATH ?? ''}`, ...env },
  });
}

const calls = (f: Fixture): string[] => (fs.existsSync(f.log) ? fs.readFileSync(f.log, 'utf8').trim().split('\n') : []);

test('clones into ~/.noscratch by default and runs install then dev with the checkout pnpm', () => {
  const f = fixture();
  const result = run(f, []);
  assert.equal(result.status, 0, result.stderr);
  const checkout = path.join(f.home, '.noscratch');
  assert.deepEqual(fs.readdirSync(f.work), []);
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), git(f.bare, 'rev-parse', 'main'));
  assert.equal(git(checkout, 'rev-parse', '--is-shallow-repository'), 'true');
  assert.deepEqual(calls(f), [`${checkout}\t-y ${PNPM} install --frozen-lockfile`, `${checkout}\t-y ${PNPM} dev`]);
});

test('passes arguments after -- to pnpm dev', () => {
  const f = fixture();
  assert.equal(run(f, ['--', '--no-electron']).status, 0);
  assert.equal(calls(f)[1]?.split('\t')[1], `-y ${PNPM} dev --no-electron`);
});

test('--dir and --ref clone the named branch into the named folder', () => {
  const f = fixture();
  const result = run(f, ['--dir', 'elsewhere/ns', '--ref', 'feature']);
  assert.equal(result.status, 0, result.stderr);
  const checkout = path.join(f.work, 'elsewhere/ns');
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), git(f.bare, 'rev-parse', 'feature'));
  assert.ok(fs.existsSync(path.join(checkout, 'feature.txt')));
});

test('reuses a clean checkout of this repository and fast-forwards it', () => {
  const f = fixture();
  assert.equal(run(f, []).status, 0);
  commit(f.seed, 'second', { 'second.txt': 'second\n' });
  const result = run(f, []);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(path.join(f.home, '.noscratch/second.txt')));
  assert.equal(calls(f).length, 4);
});

test('keeps a checkout with local changes as it is', () => {
  const f = fixture();
  assert.equal(run(f, []).status, 0);
  fs.writeFileSync(path.join(f.home, '.noscratch/local.txt'), 'mine\n');
  commit(f.seed, 'second', { 'second.txt': 'second\n' });
  const result = run(f, []);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(path.join(f.home, '.noscratch/local.txt')));
  assert.ok(!fs.existsSync(path.join(f.home, '.noscratch/second.txt')));
  assert.match(result.stdout, /local changes/);
});

test('refuses a folder that is not a checkout of this repository and leaves it untouched', () => {
  const f = fixture();
  const other = path.join(f.home, '.noscratch');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'keep.txt'), 'keep\n');
  const result = run(f, []);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not a checkout of/);
  assert.deepEqual(fs.readdirSync(other), ['keep.txt']);
  assert.deepEqual(calls(f), []);
});

test('refuses a checkout whose packageManager is not an exact pnpm version', () => {
  const f = fixture('pnpm@latest');
  const result = run(f, []);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /packageManager/);
  assert.deepEqual(calls(f), []);
});

test('passes the exit code of pnpm dev through', () => {
  const f = fixture();
  assert.equal(run(f, [], { FAKE_NPX_DEV_EXIT: '3' }).status, 3);
});

test('refuses an unknown option before touching anything', () => {
  const f = fixture();
  const result = run(f, ['--bogus']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--bogus/);
  assert.deepEqual(fs.readdirSync(f.work), []);
});

test('refuses Node.js older than 24.20 before touching anything', (t) => {
  const old = (process.env.PATH ?? '')
    .split(path.delimiter)
    .map((dir) => path.join(dir, 'node'))
    .find((candidate) => {
      if (!fs.existsSync(candidate)) return false;
      const [major = 0, minor = 0] = execFileSync(candidate, ['-p', 'process.versions.node'], { encoding: 'utf8' }).trim().split('.').map(Number);
      return major < 24 || (major === 24 && minor < 20);
    });
  if (!old) return t.skip('no Node.js older than 24.20 on PATH');
  const f = fixture();
  const result = run(f, [], {}, old);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Node\.js 24\.20/);
  assert.deepEqual(fs.readdirSync(f.work), []);
});

test('refuses --ref when the existing checkout is on another branch', () => {
  const f = fixture();
  assert.equal(run(f, []).status, 0);
  const result = run(f, ['--ref', 'feature']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /is on main, not feature/);
  assert.equal(calls(f).length, 2);
});

test('clones into an existing empty folder', () => {
  const f = fixture();
  fs.mkdirSync(path.join(f.home, '.noscratch'));
  const result = run(f, []);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(path.join(f.home, '.noscratch/package.json')));
});

test('accepts a relative local --repo on the next run', () => {
  const f = fixture();
  const relative = path.relative(f.work, f.bare);
  const first = spawnSync(process.execPath, [bin, '--repo', relative], { cwd: f.work, encoding: 'utf8', env: { ...gitEnv, HOME: f.home, PATH: `${f.fakeBin}${path.delimiter}${process.env.PATH ?? ''}` } });
  assert.equal(first.status, 0, first.stderr);
  const second = spawnSync(process.execPath, [bin, '--repo', relative], { cwd: f.work, encoding: 'utf8', env: { ...gitEnv, HOME: f.home, PATH: `${f.fakeBin}${path.delimiter}${process.env.PATH ?? ''}` } });
  assert.equal(second.status, 0, second.stderr);
});

test('starts the existing checkout when it cannot be fast-forwarded', () => {
  const f = fixture();
  assert.equal(run(f, []).status, 0);
  git(f.seed, 'commit', '-q', '--amend', '-m', 'rewritten');
  git(f.seed, 'push', '-q', '--force', 'origin', 'HEAD');
  const result = run(f, []);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /could not update/);
  assert.equal(calls(f).length, 4);
});

test('--help prints the usage and exits 0', () => {
  const f = fixture();
  const result = run(f, ['--help']);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /usage: npx -y github:nowly-lab\/noscratch/);
  assert.deepEqual(fs.readdirSync(f.work), []);
});

test('reuses a checkout cloned from a tag with the same --ref', () => {
  const f = fixture();
  git(f.seed, 'tag', 'v1');
  git(f.seed, 'push', '-q', 'origin', 'v1');
  assert.equal(run(f, ['--ref', 'v1']).status, 0);
  const result = run(f, ['--ref', 'v1']);
  assert.equal(result.status, 0, result.stderr);
});
