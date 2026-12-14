import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { readPrivate } from './descriptor.cjs';
import { createBrowserSupervisor, type BrowserSupervisor } from './browser-supervisor.cjs';
const installationSchema = z.looseObject({ installationId: z.unknown().optional(), artifactId: z.unknown().optional(), nodePath: z.unknown().optional() }).nullable();
const recordSchema = z.strictObject({
  version: z.literal(1),
  protocolVersion: z.literal(2),
  installationId: z.string().regex(/^[A-Za-z0-9-]{1,128}$/),
  artifactId: z.string().min(1),
  nodePath: z.string(),
  entrypoint: z.string(),
});
export function createPackagedBrowser({ profile }: { profile: string }): BrowserSupervisor | null {
  const file = path.join(profile, 'browser-bridge-install.json');
  const raw = readPrivate(file);
  if (raw === null) return null;
  if (fs.statSync(file).mode & 0o077) throw Error('PRIVATE_BROWSER_BRIDGE_INSTALL_REQUIRED');
  const record = recordSchema.parse(JSON.parse(raw));
  const installed = installationSchema.safeParse(JSON.parse(readPrivate(path.join(profile, 'service-install.json')) ?? 'null'));
  const installation = installed.success ? installed.data : null;
  if (
    !installation ||
    record.installationId !== installation.installationId ||
    record.artifactId !== installation.artifactId ||
    record.nodePath !== installation.nodePath
  )
    throw Error('BROWSER_BRIDGE_INSTALL_MISMATCH');
  const owned = fs.realpathSync(profile) + path.sep;
  for (const value of [record.nodePath, record.entrypoint])
    if (!path.isAbsolute(value) || !fs.realpathSync(value).startsWith(owned)) throw Error('FOREIGN_BROWSER_BRIDGE_INSTALL');
  return createBrowserSupervisor({ ...record, profile });
}
