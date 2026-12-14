// Shared test helpers: untrusted JSON and runtime modules loaded from a built
// artifact are read structurally and shape-checked, never asserted.
import { loadRuntimeModule, type LaunchAgentAdapter } from '../install.mts';
export const json = (text: string | Buffer): unknown => {
  const value: unknown = JSON.parse(String(text));
  return value;
};
export function get(value: unknown, ...keys: string[]): unknown {
  let current = value;
  for (const key of keys) current = typeof current === 'object' && current !== null ? Reflect.get(current, key) : undefined;
  return current;
}
export const text = (value: unknown, ...keys: string[]): string => {
  const result = get(value, ...keys);
  if (typeof result !== 'string') throw Error('Expected string at ' + keys.join('.'));
  return result;
};
export const codeOf = (error: unknown): unknown => get(error, 'code');
const hasFunctions = (value: unknown, names: string[]): boolean =>
  typeof value === 'object' && value !== null && names.every(name => typeof Reflect.get(value, name) === 'function');
export type ExecResult = { stdout: string };
export type TestServiceOwner = {
  createLaunchAgent(options: {
    platform: string;
    uid: () => number;
    exec: (file: string, args: string[]) => Promise<ExecResult>;
  }): LaunchAgentAdapter & { start(input: { profile: string; startupGeneration?: string }): Promise<void> };
  serviceStartupGeneration(options: { profile: string }): string | null;
  prepareServiceUpdate(options: { profile: string }): Promise<{ status: string; updateId?: string }>;
  readServiceUpdate(options: { profile: string }): { artifactId?: string; updateId?: string } | null;
  ensureService(options: { profile: string }): Promise<unknown>;
};
export type WorkspaceEntry = { name: string; provider: string; path: string };
export type TestSettings = {
  setWorkspace(key: string, value: WorkspaceEntry): unknown;
  getWorkspace(key: string): WorkspaceEntry | null;
};
// The loaded modules are claimed only as objects of functions with `unknown` results; every result a
// test reads is checked by the wrappers below before it is returned with its precise type.
type RawServiceOwner = {
  createLaunchAgent(options: Parameters<TestServiceOwner['createLaunchAgent']>[0]): unknown;
  serviceStartupGeneration(options: { profile: string }): unknown;
  prepareServiceUpdate(options: { profile: string }): unknown;
  readServiceUpdate(options: { profile: string }): unknown;
  ensureService(options: { profile: string }): Promise<unknown>;
};
type RawSettings = { setWorkspace(key: string, value: WorkspaceEntry): unknown; getWorkspace(key: string): unknown };
type TestSettingsModule = { createSettings(options: { profile: string }): unknown };
const isTestServiceOwner = (value: unknown): value is RawServiceOwner =>
  hasFunctions(value, ['createLaunchAgent', 'serviceStartupGeneration', 'prepareServiceUpdate', 'readServiceUpdate', 'ensureService']);
const isTestSettingsModule = (value: unknown): value is TestSettingsModule => hasFunctions(value, ['createSettings']);
const isRawSettings = (value: unknown): value is RawSettings => hasFunctions(value, ['setWorkspace', 'getWorkspace']);
const isLaunchAgent = (value: unknown): value is ReturnType<TestServiceOwner['createLaunchAgent']> => hasFunctions(value, ['remove', 'start']);
const optionalString = (value: unknown, key: string): boolean => {
  const member = get(value, key);
  return member === undefined || typeof member === 'string';
};
const isUpdateAdmission = (value: unknown): value is { status: string; updateId?: string } =>
  typeof get(value, 'status') === 'string' && optionalString(value, 'updateId');
const isServiceUpdate = (value: unknown): value is { artifactId?: string; updateId?: string } | null =>
  value === null || (typeof value === 'object' && optionalString(value, 'artifactId') && optionalString(value, 'updateId'));
const isWorkspaceEntry = (value: unknown): value is WorkspaceEntry | null =>
  value === null || (typeof get(value, 'name') === 'string' && typeof get(value, 'provider') === 'string' && typeof get(value, 'path') === 'string');
function checked<T>(value: unknown, guard: (value: unknown) => value is T, what: string): T {
  if (!guard(value)) throw Error('Unexpected ' + what);
  return value;
}
export const serviceOwner = (artifact: string): TestServiceOwner => {
  const owner = loadRuntimeModule(artifact, '@slack-terminal/runtime/service-owner', isTestServiceOwner);
  return {
    createLaunchAgent: options => checked(owner.createLaunchAgent(options), isLaunchAgent, 'launch agent'),
    serviceStartupGeneration: options => {
      const generation = owner.serviceStartupGeneration(options);
      if (generation !== null && typeof generation !== 'string') throw Error('Unexpected startup generation');
      return generation;
    },
    prepareServiceUpdate: async options => checked(await owner.prepareServiceUpdate(options), isUpdateAdmission, 'update admission'),
    readServiceUpdate: options => checked(owner.readServiceUpdate(options), isServiceUpdate, 'service update'),
    ensureService: options => owner.ensureService(options),
  };
};
export const settingsFor = (artifact: string, profile: string): TestSettings => {
  const settings = checked(loadRuntimeModule(artifact, '@slack-terminal/runtime/settings', isTestSettingsModule).createSettings({ profile }), isRawSettings, 'settings');
  return {
    setWorkspace: (key, value) => settings.setWorkspace(key, value),
    getWorkspace: key => checked(settings.getWorkspace(key), isWorkspaceEntry, 'workspace entry'),
  };
};
