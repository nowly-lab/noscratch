#!/usr/bin/env node
// `npx -y github:nowly-lab/noscratch` starts Noscratch in development mode (`pnpm dev`) from a
// checkout. npx may keep the first copy of this file it fetched, so it only checks the Mac, makes or
// updates the checkout and hands over to that checkout's pnpm: everything else comes from the
// checkout. Plain JavaScript because Node does not strip types inside node_modules.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HTTPS_REPO = 'https://github.com/nowly-lab/noscratch.git';
const SSH_REPO = 'git@github.com:nowly-lab/noscratch.git';
const MINIMUM_NODE = [24, 20];
// One checkout per Mac by default, wherever npx is run from: ~/.noscratch.
const DEFAULT_DIR = path.join(os.homedir(), '.noscratch');
const USAGE = 'usage: npx -y github:nowly-lab/noscratch [--dir <path> (default ~/.noscratch)] [--ref <branch>] [--repo <git url or path>] [-- <pnpm dev args>, e.g. --no-mcp: reply LLMs get no MCP server and no hooks]';

const say = (message) => void process.stdout.write(`[noscratch] ${message}\n`);
const warn = (message) => void process.stderr.write(`[noscratch] ${message}\n`);

function fail(reason) {
  warn(reason);
  process.exit(1);
}

/** @returns {{ok: true, help: boolean, dir: string, ref: string | undefined, repo: string | undefined, devArgs: string[]} | {ok: false, reason: string}} */
function parseArgs(argv) {
  const options = { help: false, dir: DEFAULT_DIR, ref: undefined, repo: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') return { ok: true, ...options, devArgs: argv.slice(index + 1) };
    if (arg === '--help' || arg === '-h') return { ok: true, ...options, help: true, devArgs: [] };
    const key = { '--dir': 'dir', '--ref': 'ref', '--repo': 'repo' }[arg];
    const value = argv[index + 1];
    if (!key) return { ok: false, reason: `unknown option ${arg}\n${USAGE}` };
    if (!value || value.startsWith('-')) return { ok: false, reason: `${arg} needs a value\n${USAGE}` };
    options[key] = value;
    index += 1;
  }
  return { ok: true, ...options, devArgs: [] };
}

function meetsNode(version) {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  return major > MINIMUM_NODE[0] || (major === MINIMUM_NODE[0] && minor >= MINIMUM_NODE[1]);
}

const isUrl = (repo) => /^[a-z+]+:\/\//i.test(repo) || /^[^/\s]+@[^/\s]+:/.test(repo);

// A local repository path is made absolute and real, so the next run compares the same string git stored.
const normalRepoArg = (repo) => (isUrl(repo) ? repo : fs.existsSync(repo) ? fs.realpathSync(repo) : path.resolve(repo));

// Same repository whether written as https, ssh, git+https, with user, port or .git.
function sameRepo(a, b) {
  const normal = (url) => {
    let value = url.trim().replace(/^git\+/, '');
    if (!isUrl(value)) value = fs.existsSync(value) ? fs.realpathSync(value) : path.resolve(value);
    return value
      .replace(/^file:\/\//, '')
      .replace(/^([^/\s]+)@([^/\s:]+):(?!\d)/, 'ssh://$1@$2/')
      .replace(/^[a-z]+:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\//i, 'https://$1/')
      .replace(/\/+$/, '')
      .replace(/\.git$/, '')
      .toLowerCase();
  };
  return normal(a) === normal(b);
}

const git = (cwd, args, env = process.env) => spawnSync('git', args, { cwd, encoding: 'utf8', env });

// The default repository over https, or over ssh for someone whose GitHub access is ssh keys only.
function defaultRepo() {
  const probe = git(process.cwd(), ['ls-remote', '--exit-code', HTTPS_REPO, 'HEAD'], { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' });
  if (probe.status === 0) return HTTPS_REPO;
  const sshCommand = process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new';
  const ssh = git(process.cwd(), ['ls-remote', '--exit-code', SSH_REPO, 'HEAD'], { ...process.env, GIT_SSH_COMMAND: sshCommand });
  return ssh.status === 0 ? SSH_REPO : HTTPS_REPO;
}

/** What to do with the checkout folder: clone, pull, keep (local changes) or refuse. */
function decideCheckout(dir, repo, ref) {
  if (!fs.existsSync(dir) || (fs.statSync(dir).isDirectory() && fs.readdirSync(dir).length === 0)) return { action: 'clone' };
  const origin = git(dir, ['remote', 'get-url', 'origin']);
  const top = git(dir, ['rev-parse', '--show-toplevel']);
  if (origin.status !== 0 || top.status !== 0 || fs.realpathSync(top.stdout.trim()) !== fs.realpathSync(dir) || !sameRepo(origin.stdout, repo))
    return { action: 'refuse', reason: `${dir} already exists and is not a checkout of ${repo}; choose another folder with --dir` };
  const branch = git(dir, ['branch', '--show-current']).stdout.trim();
  const tag = git(dir, ['describe', '--exact-match', '--tags', 'HEAD']).stdout.trim();
  if (ref && branch !== ref && tag !== ref)
    return { action: 'refuse', reason: `${dir} is on ${branch || 'a detached HEAD'}, not ${ref}; choose another folder with --dir for ${ref}` };
  const status = git(dir, ['status', '--porcelain']);
  if (status.status !== 0) return { action: 'refuse', reason: `git status failed in ${dir}: ${status.stderr.trim()}` };
  return status.stdout.trim() === '' ? { action: 'pull' } : { action: 'keep' };
}

function readPnpm(dir) {
  try {
    const manager = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).packageManager;
    if (typeof manager === 'string' && /^pnpm@\d+\.\d+\.\d+$/.test(manager)) return manager;
  } catch {
    // reported by the caller
  }
  return undefined;
}

function runStep(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (result.error) fail(`${command} could not start: ${result.error.message}`);
  return result.status ?? 1;
}

function main() {
  if (process.platform !== 'darwin') fail('Noscratch development mode runs on macOS only');
  if (!meetsNode(process.versions.node)) fail(`Node.js 24.20 or later is required (this is ${process.versions.node})`);
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed.ok) fail(parsed.reason);
  if (parsed.help) {
    say(USAGE);
    return;
  }
  if (git(process.cwd(), ['--version']).status !== 0) fail('git is required (install the Xcode command line tools: xcode-select --install)');

  const dir = path.resolve(parsed.dir);
  // https and ssh forms compare equal, so only a clone needs to know which one this Mac can use.
  let repo = parsed.repo ? normalRepoArg(parsed.repo) : HTTPS_REPO;
  const decision = decideCheckout(dir, repo, parsed.ref);
  if (decision.action === 'refuse') fail(decision.reason);
  if (decision.action === 'clone') {
    const parent = path.dirname(dir);
    fs.mkdirSync(parent, { recursive: true });
    const outer = git(parent, ['rev-parse', '--show-toplevel']);
    if (outer.status === 0) warn(`${dir} is inside the git work tree ${outer.stdout.trim()}`);
    if (!parsed.repo) repo = defaultRepo();
    say(`cloning ${repo} into ${dir}`);
    const code = runStep('git', ['clone', '--depth', '1', ...(parsed.ref ? ['--branch', parsed.ref] : []), '--', repo, dir], process.cwd());
    if (code !== 0) fail(`git clone failed (exit ${code})`);
  } else if (decision.action === 'pull') {
    say(`updating ${dir}`);
    if (runStep('git', ['pull', '--ff-only'], dir) !== 0) warn(`could not update ${dir}; starting it as it is`);
  } else {
    say(`${dir} has local changes; using it as it is`);
  }

  const pnpm = readPnpm(dir);
  if (!pnpm) fail(`${dir}/package.json has no exact pnpm packageManager (pnpm@x.y.z)`);
  const installed = runStep('npx', ['-y', pnpm, 'install', '--frozen-lockfile'], dir);
  if (installed !== 0) process.exit(installed);

  say(`starting development mode: ${pnpm} dev ${parsed.devArgs.join(' ')}`.trimEnd());
  const dev = spawn('npx', ['-y', pnpm, 'dev', ...parsed.devArgs], { cwd: dir, stdio: 'inherit' });
  // pnpm dev stops its children once whether the signal comes from the terminal or from here.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => dev.kill(signal));
  dev.on('error', (error) => fail(`npx could not start: ${error.message}`));
  dev.on('exit', (code, signal) => process.exit(code ?? 128 + (signal ? os.constants.signals[signal] : 0)));
}

main();
