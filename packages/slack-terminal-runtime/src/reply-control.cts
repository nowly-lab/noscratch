// Mac-app (management) commands over reply sessions. The server admits only
// management connections here, except reveal, which the browser chip may ask
// for; every result is a protocol Response.
import { errorCode } from './errors.cjs';
import { KNOWLEDGE_MESSAGES } from './knowledge.cjs';
import type { PendingSends } from './pending-sends.cjs';
import type { ReplyDirectory } from './reply-directory.cjs';
import type { ManagementEvent, Response, Session, Target } from './types.cjs';
export type ReplyControl = {
  list(): Response;
  confirm(input: { sessionId: string; sendId: string; text: string; attachmentIds?: string[] }): Promise<Response>;
  attach(input: { sessionId: string; sendId: string; paths: string[] }): Promise<Response>;
  detach(input: { sessionId: string; sendId: string; attachmentId: string }): Response;
  cancel(input: { sessionId: string; sendId: string }): Response;
  focusTab(sessionId: string): Promise<Response>;
  reveal(target: Target): Response;
};
export type ReplyTab = { tabId: number; connectionId: string };
export type ReplyControlManager = {
  list(): Session[];
  replyTab(sessionId: string): ReplyTab | null;
  publish(event: ManagementEvent): void;
};
export type ReplyControlOptions = {
  manager: ReplyControlManager;
  directory: ReplyDirectory;
  pending?: PendingSends;
  focusTab?: (tab: ReplyTab) => Promise<'ok' | 'TAB_CLOSED'>;
};
const messages: Record<string, string> = {
  ...KNOWLEDGE_MESSAGES,
  KNOWLEDGE_UNAVAILABLE: 'ナレッジを保存できません。Noscratch アプリを更新してください。',
  KNOWLEDGE_FAILED: 'ナレッジを保存できませんでした。',
  NOT_FOUND: '対象が見つかりません。',
  ALREADY_SENDING: '送信中です。',
  TEXT_EMPTY: '本文が空です。',
  TEXT_TOO_LONG: '本文が文字数の上限を超えています。',
  OUTCOME_UNKNOWN: '送れたか分かりません。相手の画面で確認してください。自動では送り直しません。',
  TAB_CLOSED: '元のタブが閉じています。拡張のサイドパネルから会話を開き直してください。',
  STALE_SESSION: 'セッションが入れ替わりました。',
  SESSION_ENDED: '会話が終了したため送れません。',
  NOT_READY: 'ブラウザーとの接続を待っています。',
  ATTACHMENTS_CHANGED: '添付ファイルが変わりました。確認し直してから送信してください。',
  ATTACHMENT_CHANGED: '添付ファイルの中身が変わったか、見つかりません。外して付け直してください。何も送っていません。',
  ATTACHMENT_UNSUPPORTED: 'このサービスではまだファイルを添付できません。',
  ATTACHMENT_NOT_FOUND: 'ファイルが見つかりません。',
  ATTACHMENT_NOT_A_FILE: 'フォルダーなど、ファイル以外は添付できません。',
  ATTACHMENT_NOT_READABLE: 'ファイルを読めません。macOS の「プライバシーとセキュリティ」で Noscratch にこの場所へのアクセスを許可するか、別の場所に置いてから添付してください。',
  ATTACHMENT_EMPTY_FILE: '空のファイルは添付できません。',
  ATTACHMENT_TOO_LARGE: '添付は合計25MBまでです。',
  ATTACHMENT_TOO_MANY: '添付は10ファイルまでです。',
  UPLOAD_FAILED: 'ファイルを送れませんでした。何も送られていません。もう一度「送信」を押せます。',
  PERMISSION_DENIED: 'Chrome 拡張で送信が許可されませんでした。何も送っていません。',
  PERMISSION_OFF: 'Chrome 拡張でこのサービスのツールがオフです。何も送っていません。',
  APPROVAL_EXPIRED: 'Chrome 拡張での確認が時間切れになりました。何も送っていません。',
  EXTENSION_UPDATE_REQUIRED: 'ファイルを送るには Chrome 拡張の更新が必要です。何も送っていません。',
};
const failure = (code: string): Response => ({ ok: false, code, message: messages[code] ?? '送れませんでした。' });
export function createReplyControl({ manager, directory, pending, focusTab }: ReplyControlOptions): ReplyControl {
  return {
    list: () => ({ ok: true, value: { replies: directory.list(), pending: pending?.list() ?? [] } }),
    async confirm({ sessionId, sendId, text, attachmentIds = [] }) {
      if (!pending) return failure('NOT_FOUND');
      // Second guard: an ended conversation never sends, even if its send was not discarded.
      if (manager.list().find(s => s.id === sessionId)?.state !== 'running') return failure('SESSION_ENDED');
      const result = await pending.confirm(sessionId, sendId, text, attachmentIds);
      return result.ok ? { ok: true, value: null } : failure(typeof result.code === 'string' ? result.code : 'OUTCOME_UNKNOWN');
    },
    async attach({ sessionId, sendId, paths }) {
      if (!pending) return failure('NOT_FOUND');
      const result = await pending.attach(sessionId, sendId, paths);
      return result.ok ? { ok: true, value: null } : failure(result.code);
    },
    detach({ sessionId, sendId, attachmentId }) {
      if (!pending) return failure('NOT_FOUND');
      const result = pending.detach(sessionId, sendId, attachmentId);
      return result.ok ? { ok: true, value: null } : failure(result.code);
    },
    cancel({ sessionId, sendId }) {
      if (pending?.cancel(sessionId, sendId)) return { ok: true, value: null };
      const sending = pending?.list().some(send => send.sessionId === sessionId && send.sendId === sendId && send.state === 'sending');
      return failure(sending ? 'ALREADY_SENDING' : 'NOT_FOUND');
    },
    async focusTab(sessionId) {
      const tab = manager.replyTab(sessionId);
      if (!tab || !focusTab) return failure('NOT_FOUND');
      try { return (await focusTab(tab)) === 'ok' ? { ok: true, value: null } : failure('TAB_CLOSED'); }
      catch (error) { const code = errorCode(error); return failure(code === 'TAB_CLOSED' ? code : 'NOT_READY'); }
    },
    reveal({ sessionId, generation }) {
      const session = manager.list().find(s => s.id === sessionId);
      if (!session) return failure('NOT_FOUND');
      if (session.generation !== generation) return failure('STALE_SESSION');
      manager.publish({ type: 'reveal', sessionId });
      return { ok: true, value: null };
    },
  };
}
