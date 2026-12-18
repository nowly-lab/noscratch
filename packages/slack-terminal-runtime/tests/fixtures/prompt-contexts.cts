// Reply contexts for prompt tests: one per kind of send (Slack with files, Gmail without, X).
import type { ReplyContext } from '../../src/types.cjs';
const base = { workspaceName: 'Acme', messages: [{ ts: '1.1', author: 'A', text: '質問です' }], messageTs: '1.1', threadTs: '1.1', completeness: 'complete' as const, note: '' };
export const contexts: Record<'slack' | 'gmail' | 'x', ReplyContext> = {
  slack: { ...base, workspaceId: 'T123', channelId: 'C1' },
  gmail: { ...base, provider: 'gmail', workspaceId: 'GM' + 'A'.repeat(24), channelId: 'thread', accountEmail: 'me@example.com', sourceUrl: 'https://mail.google.com/mail/u/0/#inbox/x', subject: '件名' },
  x: { ...base, provider: 'x', mode: 'reply', workspaceId: 'X1', channelId: '1.1', accountHandle: 'acme', messages: [{ ts: '1.1', author: 'other', text: 'ポスト' }] },
};
export const roles = [{ id: 'polite', title: '丁寧', description: '丁寧に' }];
