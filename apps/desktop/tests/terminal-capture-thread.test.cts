import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readThread } from '@slack-terminal/runtime/capture-thread';
import type { ThreadPageRequest } from '@slack-terminal/runtime/capture-thread';

type SlackMessage = { ts: string; thread_ts: string; text: string; user: string };
type ThreadPage = { messages: SlackMessage[]; has_more: boolean; response_metadata?: { next_cursor: string } };
type FixtureTab = { tabId: number; url: string; ready: boolean };
const root = '1720000000.000001',
  selected = '1720000002.000001';
const target = {
  type: 'read-thread',
  tabId: 42,
  workspaceId: 'T000001',
  channelId: 'C000001',
  messageTs: selected,
  threadTs: root,
};
function fixture(pages: ThreadPage[], tabs: FixtureTab[] = [{ tabId: 42, url: 'https://app.slack.com/client/T000001', ready: true }]) {
  const calls: { p: ThreadPageRequest }[] = [];
  return {
    calls,
    invoke: {
      readPage: async (p: ThreadPageRequest) => {
        calls.push({ p });
        if (tabs[0]?.url !== 'https://app.slack.com/client/T000001') throw Error('特定できません');
        return pages.shift();
      },
    },
  };
}
const msg = (id: string, thread = root, text = 'message'): SlackMessage => ({ ts: id, thread_ts: thread, text, user: 'U000001' });
test('middle reply retrieves root first and follows all cursors in the exact tab', async () => {
  const f = fixture([
    { messages: [msg(root), msg('1720000001.000001')], has_more: true, response_metadata: { next_cursor: 'next' } },
    { messages: [msg(selected)], has_more: false },
  ]);
  const c = await readThread(target, f.invoke);
  assert.deepEqual(
    c.messages.map((m) => m.ts),
    [root, '1720000001.000001', selected],
  );
  assert.equal(c.completeness, 'complete');
  assert.equal(f.calls.at(-1)?.p.cursor, 'next');
});
test('reply timestamp resolves parent and restarts from the first page', async () => {
  const f = fixture([
    { messages: [msg(selected)], has_more: false },
    { messages: [msg(root), msg(selected)], has_more: false },
  ]);
  const c = await readThread({ ...target, threadTs: selected }, f.invoke);
  assert.equal(c.threadTs, root);
  assert.equal(f.calls.at(-1)?.p.threadId, root);
});
test('wrong workspace or foreign-thread response never becomes a draft context', async () => {
  const f = fixture([], [{ tabId: 42, url: 'https://app.slack.com/client/T999999', ready: true }]);
  await assert.rejects(readThread(target, f.invoke), /特定/);
  assert.equal(f.calls.length, 1);
  const g = fixture([
    { messages: [msg(root), msg(selected, '1720000009.000001')], has_more: false },
    { messages: [msg(root), msg(selected)], has_more: false },
  ]);
  await assert.rejects(readThread(target, g.invoke));
});
test('missing selected message and repeated pagination cursor fail explicitly', async () => {
  await assert.rejects(
    readThread(target, fixture([{ messages: [msg(root)], has_more: false }]).invoke),
    /確認できません/,
  );
  const p: ThreadPage = { messages: [msg(root), msg(selected)], has_more: true, response_metadata: { next_cursor: 'same' } };
  await assert.rejects(readThread(target, fixture([p, p]).invoke), /続き/);
});
test('bounded thread retains parent and selected message and labels omission', async () => {
  const f = fixture([
    {
      messages: [
        msg(root),
        ...Array.from({ length: 8 }, (_, i) => msg(`1720000001.00000${i}`, root, 'a'.repeat(10000))),
        msg(selected),
      ],
      has_more: false,
    },
  ]);
  const c = await readThread(target, f.invoke);
  assert.equal(c.completeness, 'partial');
  assert.equal(c.messages[0].ts, root);
  assert.equal(c.messages.at(-1)?.ts, selected);
});
