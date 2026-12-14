import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ReplyMeta } from '@slack-terminal/runtime/types';
import { createRevealController } from '../terminal/reveal.cjs';

const meta = (sessionId: string, startedAt: number): ReplyMeta => ({
  sessionId, generation: 'g-' + sessionId, provider: 'slack', workspaceName: 'Acme 開発',
  conversationLabel: 'Acme 開発', llm: 'claude', startedAt,
});
function fixture(start = 1_000) {
  let clock = start;
  const revealed: string[] = [];
  const controller = createRevealController({ reveal: sessionId => revealed.push(sessionId), now: () => clock });
  return { controller, revealed, advance(ms: number) { clock += ms; } };
}

test('reveals once per new reply session', () => {
  const { controller, revealed, advance } = fixture();
  controller.connected();
  advance(10);
  controller.handle({ type: 'reply-meta', meta: meta('a', 1_010) });
  controller.handle({ type: 'reply-meta', meta: meta('a', 1_010) });
  controller.handle({ type: 'reply-meta', meta: meta('b', 1_011) });
  controller.handle({ type: 'session', session: { id: 'c', generation: 'g', title: 'x', cwd: '/', state: 'running', exitCode: null, controller: null, cols: 80, rows: 24, sequence: 0 } });
  assert.deepEqual(revealed, ['a', 'b']);
});

test('explicit reveal always reveals', () => {
  const { controller, revealed, advance } = fixture();
  controller.connected();
  advance(5);
  controller.handle({ type: 'reply-meta', meta: meta('a', 1_005) });
  controller.handle({ type: 'reveal', sessionId: 'a' });
  controller.handle({ type: 'reveal', sessionId: 'a' });
  controller.handle({ type: 'reveal', sessionId: 'old' });
  assert.deepEqual(revealed, ['a', 'a', 'a', 'old']);
});

test('ignores reply-meta replayed by reply-list on reconnect', () => {
  const { controller, revealed, advance } = fixture(5_000);
  controller.connected();
  controller.listed([meta('listed', 4_000)]);
  controller.handle({ type: 'reply-meta', meta: meta('listed', 4_000) });
  // A meta that started before this connection is a replay even when the list missed it.
  controller.handle({ type: 'reply-meta', meta: meta('earlier', 4_500) });
  assert.deepEqual(revealed, []);
  advance(1_000);
  controller.connected();
  controller.listed([meta('listed', 4_000)]);
  controller.handle({ type: 'reply-meta', meta: meta('fresh', 6_100) });
  assert.deepEqual(revealed, ['fresh']);
});
