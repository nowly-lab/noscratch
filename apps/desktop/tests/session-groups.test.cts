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

const rowDetail = member(loadModule(path.resolve(__dirname, '../terminal/session-groups.ts')), 'rowDetail');
const resumedNotice = member(loadModule(path.resolve(__dirname, '../terminal/session-groups.ts')), 'resumedNotice');
const MINUTE = 60_000;
test('a resumed reply says so in its row', () => {
  const now = 100 * MINUTE;
  assert.equal(rowDetail(session('a'), { ...meta('a', 'slack', now - 12 * MINUTE), llm: 'claude', resumedAt: now - MINUTE }, now), 'Claude Code · 再開 · 12分前');
  assert.equal(rowDetail(session('a'), meta('a', 'slack', now - 12 * MINUTE), now), 'Codex · 12分前');
  assert.equal(rowDetail({ ...session('a'), state: 'exited' }, { ...meta('a', 'slack', 0), resumedAt: 1 }, now), 'Codex · 終了');
  assert.equal(rowDetail(session('a'), null, now), '実行中');
});
test('the notice counts the replies that came back after the restart', () => {
  const sessions = [session('a'), session('b'), session('c')];
  assert.equal(resumedNotice(sessions, [{ ...meta('a', 'slack', 1), resumedAt: 5 }, { ...meta('b', 'gmail', 1), resumedAt: 5 }, meta('c', 'slack', 1)]), 'サーバーの再起動前の返信 2 件を続きから再開しました');
  assert.equal(resumedNotice(sessions, [meta('a', 'slack', 1)]), null);
  assert.equal(resumedNotice([session('a', 'g2')], [{ ...meta('a', 'slack', 1, 'g1'), resumedAt: 5 }]), null, 'a meta from another generation does not count');
  assert.equal(resumedNotice([{ ...session('a'), state: 'exited' }], [{ ...meta('a', 'slack', 1), resumedAt: 5 }]), null, 'a resume that ended at once (its conversation was gone) does not count');
});

test('a knowledge LLM is named as such, so it never reads like the reply of the same message', () => {
  const replyName = member(loadModule(path.resolve(__dirname, '../terminal/session-groups.ts')), 'replyName');
  const reply = meta('#general', 'slack', 1);
  assert.equal(replyName(reply), '#general · Acme 開発');
  assert.equal(replyName({ ...reply, purpose: 'knowledge' }), 'ナレッジ · #general · Acme 開発');
});
