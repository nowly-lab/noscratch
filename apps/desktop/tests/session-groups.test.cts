import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { z } from 'zod';
import type { ReplyMeta, Session } from '@slack-terminal/runtime/types';
import { loadModule, member, shape } from './helpers/typed-loaders-a.cjs';

// session-groups.ts is renderer TypeScript; it is transpiled here and its result validated.
const groupSessions = member(loadModule(path.resolve(__dirname, '../terminal/session-groups.ts')), 'groupSessions');
const Groups = z.array(z.object({
  id: z.string(), label: z.string(), count: z.number(), collapsed: z.boolean(),
  rows: z.array(z.object({ session: z.object({ id: z.string() }), meta: z.object({ provider: z.string() }).nullable() })),
}));
const session = (id: string, generation = 'g'): Session => ({ id, generation, title: 'Codex · ' + id, cwd: '/tmp', state: 'running', exitCode: null, controller: null, cols: 80, rows: 24, sequence: 0 });
const meta = (sessionId: string, provider: ReplyMeta['provider'], startedAt: number, generation = 'g'): ReplyMeta => ({
  sessionId, generation, provider, workspaceName: 'Acme 開発', conversationLabel: sessionId, llm: 'codex', startedAt,
});
const group = (sessions: Session[], replies: ReplyMeta[]) => shape(Groups, groupSessions(sessions, replies));

test('groups by provider in fixed order and collapses empty groups', () => {
  const groups = group(
    [session('x1'), session('slack-old'), session('cw'), session('slack-new')],
    [meta('slack-old', 'slack', 1), meta('slack-new', 'slack', 3), meta('cw', 'chatwork', 2), meta('x1', 'x', 4)],
  );
  assert.deepEqual(groups.map(g => [g.id, g.label, g.count, g.collapsed]), [
    ['slack', 'Slack', 2, false],
    ['chatwork', 'Chatwork', 1, false],
    ['gmail', 'Gmail', 0, true],
    ['x', 'X', 1, false],
    ['teams', 'Teams', 0, true],
    ['other', 'その他', 0, true],
  ]);
  assert.deepEqual(groups[0]?.rows.map(row => row.session.id), ['slack-new', 'slack-old'], 'rows are newest first');
});

test('sessions without reply meta go to その他', () => {
  const groups = group(
    [session('plain-1'), session('stale', 'g2'), session('plain-2'), session('gmail')],
    [meta('stale', 'slack', 5, 'g1'), meta('gmail', 'gmail', 6)],
  );
  const other = groups.find(g => g.id === 'other');
  assert.equal(other?.label, 'その他');
  assert.equal(other?.collapsed, false);
  assert.deepEqual(other?.rows.map(row => [row.session.id, row.meta]), [['plain-2', null], ['stale', null], ['plain-1', null]]);
  assert.equal(groups.find(g => g.id === 'slack')?.count, 0, 'a meta from an older generation does not claim the session');
  assert.equal(groups.find(g => g.id === 'gmail')?.count, 1);
});
