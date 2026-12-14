import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DEFAULT_WINDOW_STATE, loadWindowState, saveWindowState } from '../terminal/window-state.cjs';

const display = [{ x: 0, y: 0, width: 1440, height: 875 }];
function profile(t: TestContext): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'noscratch-window-state-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('restores saved bounds and falls back when off screen', t => {
  const dir = profile(t);
  assert.deepEqual(loadWindowState(dir, display), DEFAULT_WINDOW_STATE);
  assert.deepEqual(DEFAULT_WINDOW_STATE, { width: 1180, height: 760 });
  saveWindowState(dir, { x: 120, y: 80, width: 980, height: 640 });
  assert.equal(fs.statSync(path.join(dir, 'window-state.json')).mode & 0o777, 0o600);
  assert.deepEqual(loadWindowState(dir, display), { x: 120, y: 80, width: 980, height: 640 });
  // A display that was unplugged leaves the saved window off screen.
  saveWindowState(dir, { x: 3000, y: 200, width: 980, height: 640 });
  assert.deepEqual(loadWindowState(dir, display), DEFAULT_WINDOW_STATE);
  assert.deepEqual(loadWindowState(dir, [...display, { x: 1440, y: 0, width: 2560, height: 1440 }]), { x: 3000, y: 200, width: 980, height: 640 });
  // Sizes below the minimum and broken files are not trusted.
  saveWindowState(dir, { x: 10, y: 10, width: 200, height: 100 });
  assert.deepEqual(loadWindowState(dir, display), { x: 10, y: 10, width: 760, height: 480 });
  fs.writeFileSync(path.join(dir, 'window-state.json'), '{"x":"left"');
  assert.deepEqual(loadWindowState(dir, display), DEFAULT_WINDOW_STATE);
});
