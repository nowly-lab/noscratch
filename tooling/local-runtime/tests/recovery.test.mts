import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PathLike } from 'node:fs';
import { get, json, settingsFor } from './helpers.mts';
import type { InstallOptions, InstallReceipt } from '../install.mts';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { buildRuntime } from '../build.mts';
import { installRuntime, restoreRuntime } from '../install.mts';

const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'slack-recovery-')));
test.after(() => fs.rm(temp, { recursive: true, force: true }));
const artifact = path.join(temp, 'artifact');
test.before(() => buildRuntime({ out: artifact }));
type Fixture = { root: string; profile: string; hostDirectory: string; options: InstallOptions & { hostDirectory: string; launchAgent: { remove(): Promise<void> } } };
const backupOf = (receipt: InstallReceipt): string => {
  if (receipt.status !== 'active') throw Error('Installation staged: ' + receipt.reason);
  return receipt.backup;
};
async function fixture(name: string): Promise<Fixture> {
  const root = path.join(temp, name),
    profile = path.join(root, 'profile'),
    hostDirectory = path.join(root, 'hosts');
  await fs.mkdir(path.join(profile, 'bin'), { recursive: true });
  await fs.mkdir(hostDirectory, { recursive: true });
  for (const name of ['launcher.cjs', 'native-host.cjs', 'slack-terminal', 'chrome-native-host'])
    await fs.writeFile(path.join(profile, 'bin', name), 'legacy ' + name, { mode: 0o700 });
  await fs.writeFile(
    path.join(hostDirectory, 'com.nowly.slack_terminal.json'),
    JSON.stringify({
      name: 'com.nowly.slack_terminal',
      path: path.join(profile, 'chrome-native-host'),
      type: 'stdio',
      allowed_origins: ['chrome-extension://pjkdpflanamfnnagnjidmjgnlmflhpgn/'],
    }),
  );
  return {
    root,
    profile,
    hostDirectory,
    options: {
      artifact,
      profile,
      hostDirectory,
      home: root,
      activate: true,
      healthCheck: async () => {},
      doctor: async () => ({ ok: true, codexPath: '/bin/sh' }),
      launchAgent: { remove: async () => {} },
    },
  };
}
type Entry = { bytes: string; mode: number } | null;
async function state(f: Fixture) {
  const entries: Record<string, Entry | string> = {};
  for (const file of [
    'service-install.json',
    'browser-bridge-install.json',
    'runtime-active.json',
    'workspace-folders.json',
    'workspace-folders.json.v1.bak',
    'bin/launcher.cjs',
    'bin/native-host.cjs',
    'bin/slack-terminal',
    'bin/chrome-native-host',
  ]) {
    try {
      entries[file] = {
        bytes: (await fs.readFile(path.join(f.profile, file))).toString('base64'),
        mode: (await fs.stat(path.join(f.profile, file))).mode & 0o777,
      };
    } catch (e) {
      if (get(e, 'code') !== 'ENOENT') throw e;
      entries[file] = null;
    }
  }
  try {
    entries.current = await fs.readlink(path.join(f.profile, 'runtime/current'));
  } catch (e) {
    if (get(e, 'code') !== 'ENOENT') throw e;
    entries.current = null;
  }
  try {
    entries.host = (await fs.readFile(path.join(f.hostDirectory, 'com.nowly.slack_terminal.json'))).toString('base64');
  } catch (e) {
    if (get(e, 'code') !== 'ENOENT') throw e;
    entries.host = null;
  }
  return entries;
}
for (const update of [false, true])
  for (const failAt of ['backup', 'swap', 'verify'])
    test(`desktop ${update ? 'update' : 'legacy'} restores entire runtime after ${failAt} failure`, async () => {
      const source = await fs.readFile(new URL('../../../apps/desktop/install-terminal.mts', import.meta.url), 'utf8');
      assert.match(source, /export async function installTerminal/);
      const { installTerminal } = await import('../../../apps/desktop/install-terminal.mts');
      const f = await fixture(`desktop-${update}-${failAt}`);
      if (update) await installRuntime(f.options);
      const before = await state(f),
        target = path.join(f.root, 'Slack Terminal.app'),
        stage = path.join(f.root, 'stage.app'),
        backup = path.join(f.root, 'backup.app');
      await fs.mkdir(target);
      await fs.writeFile(path.join(target, 'identity'), 'old-app');
      const fileSystem = {
        ...fs,
        rename: async (from: PathLike, to: PathLike) => {
          if (
            (failAt === 'backup' && from === target && to === backup) ||
            (failAt === 'swap' && from === stage && to === target)
          )
            throw Error('injected ' + failAt);
          return fs.rename(from, to);
        },
      };
      await assert.rejects(
        installTerminal({
          artifact,
          profile: f.profile,
          target,
          stage,
          backup,
          fileSystem,
          packageApp: async () => {
            await fs.mkdir(stage);
            await fs.writeFile(path.join(stage, 'identity'), 'new-app');
            return { bundle: stage, bundleId: 'com.nowly.slack-terminal', runtimeHash: 'unused', electronBundledRuntimeHash: 'unused', bundleHash: 'unused' };
          },
          run: file => {
            if (file === '/bin/ps') return '';
            if (file === '/usr/bin/plutil') return 'com.nowly.slack-terminal';
            if (failAt === 'verify') throw Error('injected verify');
            return '';
          },
          activateRuntime: () => installRuntime(f.options),
          recoverRuntime: options =>
            restoreRuntime({ ...options, hostDirectory: f.hostDirectory, launchAgent: f.options.launchAgent }),
        }),
        new RegExp('injected ' + failAt),
      );
      assert.equal(await fs.readFile(path.join(target, 'identity'), 'utf8'), 'old-app');
      assert.deepEqual(await state(f), before);
      await assert.rejects(fs.access(path.join(f.profile, 'runtime-installing.json')), { code: 'ENOENT' });
    });
for (const absent of [false, true])
  test(`durable recovery restores native host/launchers and their absence (${absent}) after interruption`, async () => {
    const f = await fixture('interruption-' + absent);
    if (absent) {
      await fs.rm(path.join(f.profile, 'bin'), { recursive: true });
      await fs.rm(path.join(f.hostDirectory, 'com.nowly.slack_terminal.json'));
    }
    const oldSettings = JSON.stringify({ version: 1, folders: { T0EXAMPLE1: { name: 'legacy', path: f.root } } });
    await fs.writeFile(path.join(f.profile, 'workspace-folders.json'), oldSettings, { mode: 0o600 });
    const before = await state(f),
      receipt = await installRuntime(f.options);
    if (absent) await fs.writeFile(path.join(f.profile, 'workspace-folders.json'), oldSettings); // Interruption after backup write, before workspace replacement.
    // Recreate the on-disk marker left by termination after host activation.
    await fs.writeFile(
      path.join(f.profile, 'runtime-installing.json'),
      JSON.stringify({ backup: backupOf(receipt), artifactId: receipt.artifactHash }),
    );
    await restoreRuntime({
      artifact,
      profile: f.profile,
      backup: backupOf(receipt),
      hostDirectory: f.hostDirectory,
      launchAgent: f.options.launchAgent,
    });
    assert.deepEqual(await state(f), before);
    await assert.rejects(fs.access(path.join(f.profile, 'runtime-installing.json')), { code: 'ENOENT' });
  });
test('successful workspace update during health failure survives rollback', async () => {
  const f = await fixture('concurrent');
  await fs.writeFile(
    path.join(f.profile, 'workspace-folders.json'),
    JSON.stringify({ version: 1, folders: { T0EXAMPLE1: { name: 'nowly', path: f.root } } }),
  );
  let release = () => {}, entered = () => {};
  const barrier = new Promise<void>(r => {
      entered = r;
    }),
    gate = new Promise<void>(r => {
      release = r;
    });
  const installing = installRuntime({
    ...f.options,
    healthCheck: async () => {
      entered();
      await gate;
      throw Error('health failed');
    },
  });
  await barrier;
  const settings = settingsFor(artifact, f.profile);
  settings.setWorkspace('T0EXAMPLE1', { name: 'saved during install', provider: 'slack', path: f.profile });
  release();
  await assert.rejects(installing, /health failed/);
  assert.equal(settings.getWorkspace('T0EXAMPLE1')?.path, f.profile);
  assert.equal(settings.getWorkspace('T0EXAMPLE1')?.name, 'saved during install');
});

test('workspace write after installer migration also wins over later activation failure', async () => {
  const f = await fixture('after-migration');
  await installRuntime(f.options);
  await fs.writeFile(
    path.join(f.profile, 'workspace-folders.json'),
    JSON.stringify({ version: 1, folders: { T0EXAMPLE1: { name: 'nowly', path: f.root } } }),
  );
  let release = () => {}, entered = () => {};
  const barrier = new Promise<void>(r => {
      entered = r;
    }),
    gate = new Promise<void>(r => {
      release = r;
    });
  const installing = installRuntime({
    ...f.options,
    launchAgent: {
      remove: async () => {
        entered();
        await gate;
        throw Error('unload failed');
      },
    },
  });
  await barrier;
  const settings = settingsFor(artifact, f.profile);
  settings.setWorkspace('T0EXAMPLE1', { name: 'saved after migration', provider: 'slack', path: f.profile });
  release();
  await assert.rejects(installing, /unload failed/);
  assert.equal(settings.getWorkspace('T0EXAMPLE1')?.path, f.profile);
  assert.equal(settings.getWorkspace('T0EXAMPLE1')?.name, 'saved after migration');
  assert.equal(get(json(await fs.readFile(path.join(f.profile, 'workspace-folders.json.v1.bak'))), 'version'), 1);
});

async function pausedSettingsChild(f: Fixture, installing: boolean | 'restore') {
  const child = spawn(
    path.join(artifact, 'bin/node'),
    [
      fileURLToPath(new URL('./fixtures/paused-settings-child.mts', import.meta.url)),
      artifact,
      f.profile,
      f.hostDirectory,
      installing === 'restore' ? 'restore' : installing ? 'install' : 'writer',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let error = '';
  child.stderr.on('data', (chunk: Buffer) => (error += chunk));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(Error('Child did not lock settings: ' + error));
    }, 15000);
    child.stdout.once('data', () => {
      clearTimeout(timer);
      resolve();
    });
    child.once('exit', () => {
      clearTimeout(timer);
      reject(Error('Child exited before settings lock: ' + error));
    });
  });
  return child;
}
test('retained settings locks from actually killed installer and recovery are safely recovered', async t => {
  const f = await fixture('killed-installer');
  await fs.writeFile(
    path.join(f.profile, 'workspace-folders.json'),
    JSON.stringify({ version: 1, folders: { T0EXAMPLE1: { name: 'legacy', path: f.root } } }),
    { mode: 0o600 },
  );
  const before = await state(f),
    child = await pausedSettingsChild(f, true);
  t.after(() => child.kill('SIGKILL'));
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
  const recoveryChild = await pausedSettingsChild(f, 'restore');
  t.after(() => recoveryChild.kill('SIGKILL'));
  const recoveryExited = once(recoveryChild, 'exit');
  recoveryChild.kill('SIGKILL');
  await recoveryExited;
  const marker = json(await fs.readFile(path.join(f.profile, 'runtime-installing.json')));
  await restoreRuntime({
    artifact,
    profile: f.profile,
    backup: String(get(marker, 'backup')),
    hostDirectory: f.hostDirectory,
    launchAgent: f.options.launchAgent,
  });
  assert.deepEqual(await state(f), before);
  await assert.rejects(fs.access(path.join(f.profile, 'settings.lock')), { code: 'ENOENT' });
  await assert.rejects(fs.access(path.join(f.profile, 'runtime-installing.json')), { code: 'ENOENT' });
});
test('live or unknown settings writer is refused and preserved by recovery', async t => {
  const f = await fixture('live-settings-writer'),
    original = JSON.stringify({ version: 1, folders: { T0EXAMPLE1: { name: 'legacy', path: f.root } } });
  await fs.writeFile(path.join(f.profile, 'workspace-folders.json'), original, { mode: 0o600 });
  const receipt = await installRuntime(f.options),
    lock = path.join(f.profile, 'settings.lock');
  const recover = () =>
    restoreRuntime({
      artifact,
      profile: f.profile,
      backup: backupOf(receipt),
      hostDirectory: f.hostDirectory,
      launchAgent: f.options.launchAgent,
    });
  await fs.mkdir(lock);
  const initial = await state(f);
  await assert.rejects(recover(), { code: 'PROFILE_LOCKED' });
  assert.deepEqual(await state(f), initial);
  assert.deepEqual(await fs.readdir(lock), []);
  await fs.rmdir(lock); // Only the test-created, known empty fixture lock.
  await fs.writeFile(path.join(f.profile, 'workspace-folders.json'), original);
  const child = await pausedSettingsChild(f, false);
  t.after(() => child.kill('SIGKILL'));
  const ownerBefore = await fs.readFile(path.join(lock, 'owner.json'), 'utf8'),
    before = await state(f);
  await assert.rejects(recover(), { code: 'PROFILE_LOCKED' });
  assert.deepEqual(await state(f), before);
  assert.equal(await fs.readFile(path.join(lock, 'owner.json'), 'utf8'), ownerBefore);
  assert.equal(child.exitCode, null);
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
  await recover();
  await assert.rejects(fs.access(lock), { code: 'ENOENT' });
});

test('version-one recovery snapshot without new bridge metadata remains recoverable', async () => {
  const f = await fixture('old-snapshot');
  const legacy = '{"legacy":"original metadata"}';
  await fs.writeFile(path.join(f.profile,'opentabs-install.json'),legacy,{mode:0o600});
  const receipt = await installRuntime(f.options);
  const file = path.join(backupOf(receipt),'recovery.json');
  const snapshot = json(await fs.readFile(file,'utf8'));
  // Reproduce the format emitted before SE-006, not the new install format.
  for (const [section, key] of [['before','browser-bridge-install.json'],['before','service-update.json'],['expected','browser-bridge-install.json']] as const) {
    const record = get(snapshot, section);
    if (typeof record === 'object' && record !== null) Reflect.deleteProperty(record, key);
  }
  await fs.writeFile(file,JSON.stringify(snapshot),{mode:0o600});
  await fs.unlink(path.join(f.profile,'browser-bridge-install.json'));
  await restoreRuntime({...f.options,backup:backupOf(receipt)});
  assert.equal(await fs.readFile(path.join(f.profile,'opentabs-install.json'),'utf8'),legacy);
  await assert.rejects(fs.access(path.join(f.profile,'browser-bridge-install.json')),{code:'ENOENT'});
});
