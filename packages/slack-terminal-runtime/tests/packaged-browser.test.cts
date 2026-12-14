import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createPackagedBrowser } from '../src/packaged-browser.cjs';
test('installed record fails closed for mixed artifact identity and outside-profile paths', (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'packaged-browser-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  assert.equal(createPackagedBrowser({ profile }), null);
  const paths = ['node', 'entry.js', 'slack', 'chatwork', 'gmail'].map((file) => path.join(profile, file));
  for (const file of paths) fs.writeFileSync(file, 'fixture');
  const record = {
    version: 1,
    protocolVersion: 2,
    installationId: 'fixture',
    artifactId: 'new',
    nodePath: paths[0],
    entrypoint: paths[1],
  };
  const write = () =>
    fs.writeFileSync(path.join(profile, 'browser-bridge-install.json'), JSON.stringify(record), { mode: 0o600 });
  write();
  fs.writeFileSync(
    path.join(profile, 'service-install.json'),
    JSON.stringify({ installationId: 'fixture', artifactId: 'old', nodePath: paths[0] }),
    { mode: 0o600 },
  );
  assert.throws(() => createPackagedBrowser({ profile }), /MISMATCH/);
  fs.writeFileSync(
    path.join(profile, 'service-install.json'),
    JSON.stringify({ installationId: 'fixture', artifactId: 'new', nodePath: paths[0] }),
    { mode: 0o600 },
  );
  record.entrypoint = process.execPath;
  write();
  assert.throws(() => createPackagedBrowser({ profile }), /FOREIGN/);
});
