import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { installRuntime, restoreRuntime } from '../../tooling/local-runtime/install.mts';
import { inventory, hash } from '../../tooling/local-runtime/build.mts';
import { errorCode, readProductBrand } from './product-metadata.mts';
import type { PackageTerminalOptions, PackagedTerminal } from './package-terminal.mts';
const brand=await readProductBrand();
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export interface InstallRun {
  (file: string, args: string[], options: { encoding: 'utf8' }): string;
  (file: string, args: string[]): unknown;
}
export type InstallFileSystem = Pick<typeof fs, 'access' | 'lstat' | 'mkdir' | 'rename'>;
export interface InstallTerminalOptions {
  artifact?: string;
  stamp?: string;
  target?: string;
  legacyTarget?: string | null;
  stage?: string;
  profile?: string;
  backup?: string;
  fileSystem?: InstallFileSystem;
  run?: InstallRun;
  packageApp?: (options: PackageTerminalOptions) => Promise<PackagedTerminal>;
  activateRuntime?: typeof installRuntime;
  recoverRuntime?: typeof restoreRuntime;
}
export async function installTerminal({
  artifact = process.env.SLACK_TERMINAL_ARTIFACT || path.join(root, '.dwarf/local-runtime/artifact'),
  stamp = new Date().toISOString().replaceAll(':', '-'),
  target = '/Applications/'+brand.bundleName,
  legacyTarget = target === '/Applications/'+brand.bundleName ? '/Applications/Slack Terminal.app' : null,
  stage = `/Applications/.Noscratch-${stamp}.app`,
  profile = path.join(os.homedir(), 'Library/Application Support/Slack Terminal'),
  backup,
  fileSystem = fs,
  run = execFileSync,
  packageApp = async options => (await import('./package-terminal.mts')).packageTerminal(options),
  activateRuntime = installRuntime,
  recoverRuntime = restoreRuntime,
}: InstallTerminalOptions = {}) {
  const packaged = await packageApp({ artifact, bundle: stage });
  const rows = run('/bin/ps', ['-axo', 'command='], { encoding: 'utf8' }).split('\n');
  const candidates=[target,legacyTarget].filter((bundle): bundle is string=>!!bundle);
  if(rows.some(row=>candidates.some(bundle=>[brand.name,'Electron'].some(name=>row.trim()===bundle+'/Contents/MacOS/'+name||row.trim().startsWith(bundle+'/Contents/MacOS/'+name+' ')))))
    throw Error('Close the existing Noscratch or legacy app after saving work, then retry. Prepared bundle: '+stage);
  const exists=async (file: string): Promise<boolean>=>{try{await fileSystem.access(file);return true;}catch(error){if(errorCode(error)==='ENOENT')return false;throw error;}};
  const currentExists=await exists(target),legacyExists=legacyTarget&&legacyTarget!==target&&await exists(legacyTarget);
  if(currentExists&&legacyExists)throw Error('AMBIGUOUS_APP_INSTALLATIONS: preserve one installation before migration');
  const previous=currentExists?target:legacyExists?legacyTarget:null;
  if(previous){const info=await fileSystem.lstat(previous);if(info.isSymbolicLink()||!info.isDirectory())throw Error('UNSAFE_EXISTING_BUNDLE');
    const identity=run('/usr/bin/plutil',['-extract','CFBundleIdentifier','raw',path.join(previous,'Contents/Info.plist')],{encoding:'utf8'}).trim();
    if(identity!=='com.nowly.slack-terminal')throw Error('UNRELATED_EXISTING_BUNDLE');}
  const backupPath=backup||path.join(os.homedir(),'Library/Application Support/Slack Terminal Backups',stamp,path.basename(previous||target));
  const installed = await activateRuntime({ artifact, profile, activate: true });
  if (installed.status !== 'active')
    throw Error('Shared runtime staged: ' + installed.reason + '; prepared bundle ' + stage);
  let backedUp = false,
    swapped = false;
  try {
    if (previous) {
      await fileSystem.mkdir(path.dirname(backupPath), { recursive: true });
      await fileSystem.rename(previous, backupPath);
      backedUp = true;
    }
    await fileSystem.rename(stage, target);
    swapped = true;
    run('/usr/bin/codesign', ['--verify', '--deep', '--strict', target]);
    if (hash(JSON.stringify(await inventory(target))) !== packaged.bundleHash)
      throw Error('Installed bundle inventory mismatch');
    run('/usr/bin/open', [target]);
    return { ...packaged, bundle: target, backup: backedUp ? backupPath : null, migratedFrom: previous&&previous!==target?previous:null, runtime: installed, launched: true };
  } catch (error) {
    const failures: unknown[] = [];
    try {
      if (swapped) await fileSystem.rename(target, stage);
      if (backedUp && previous) await fileSystem.rename(backupPath, previous);
    } catch (failure) {
      failures.push(failure);
    }
    // Restore the exact durable snapshot, including an initial legacy migration
    // with no previous shared release. App-backup failures reach this boundary too.
    try {
      await recoverRuntime({ artifact, profile, backup: installed.backup });
    } catch (failure) {
      failures.push(failure);
    }
    if (failures.length)
      throw new AggregateError([error, ...failures], 'Desktop installation failed; recovery requires attention');
    throw error;
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  console.log(JSON.stringify(await installTerminal()));
