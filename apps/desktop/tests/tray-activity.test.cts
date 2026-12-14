import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createTrayActivity } from '../terminal/tray-activity.cjs';

function tray() {
  const titles: string[] = [];
  return { titles, setTitle(title: string) { titles.push(title); } };
}
function timers(t: TestContext) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.after(() => t.mock.timers.reset());
}

test('animates while sessions run and stops at zero', t => {
  timers(t);
  const target = tray();
  const activity = createTrayActivity(target, { intervalMs: 400 });
  activity.setRunning(2);
  for (let i = 0; i < 4; i++) t.mock.timers.tick(400);
  assert.deepEqual(target.titles, ['>_', '>_ ·', '>_ ··', '>_ ···', '>_']);
  activity.setRunning(1);
  assert.equal(target.titles.length, 5, 'a count change while running keeps the same animation');
  activity.setRunning(0);
  assert.equal(target.titles.at(-1), '>_');
  const settled = target.titles.length;
  t.mock.timers.tick(2_000);
  assert.equal(target.titles.length, settled, 'no frames after the last session ends');
  activity.dispose();
});

test('static indicator when animations are reduced', t => {
  timers(t);
  const target = tray();
  const activity = createTrayActivity(target, { intervalMs: 400, richAnimations: () => false });
  activity.setRunning(1);
  t.mock.timers.tick(1_600);
  assert.deepEqual(target.titles, ['● >_']);
  activity.setRunning(0);
  assert.deepEqual(target.titles, ['● >_', '>_']);
});
