// Decides when the Mac app comes to the front for a reply. A reply session
// reveals itself once, when its reply-meta is first seen live; an explicit
// reveal event (the browser chip's 「アプリで開く」) always reveals. Metas the
// app learns from reply-list after a (re)connect, or that started before the
// connection, are replays and never reveal.
import type { ReplyMeta, ServerEvent } from '@slack-terminal/runtime/types';

export type RevealController = {
  connected(): void;
  listed(replies: ReplyMeta[]): void;
  handle(event: ServerEvent): void;
};
export type RevealOptions = { reveal(sessionId: string): void; now(): number };

export function createRevealController({ reveal, now }: RevealOptions): RevealController {
  const seen = new Set<string>();
  let connectedAt = now();
  return {
    connected() { connectedAt = now(); },
    listed(replies) { for (const meta of replies) seen.add(meta.sessionId); },
    handle(event) {
      if (event.type === 'reveal') { reveal(event.sessionId); return; }
      if (event.type !== 'reply-meta' || seen.has(event.meta.sessionId)) return;
      seen.add(event.meta.sessionId);
      if (event.meta.startedAt >= connectedAt) reveal(event.meta.sessionId);
    },
  };
}
