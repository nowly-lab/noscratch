// Sends the LLM asked for, held until the user presses 送信 in the Mac app.
// One per session: a new request replaces a waiting one; a send under way is
// finished and recorded by the operation ledger, never replaced or dropped.
// Files ride along only on services that can send them (Slack for now); their bytes
// are read when 送信 is pressed and only if they still match what the user saw.
import { sendLimit, type DispatchBinding, type DispatchCall, type DispatchResult } from './provider-dispatch.cjs';
import { ATTACHMENT_MAX_BYTES, ATTACHMENT_MAX_FILES, attachmentsSupported, type Attachments, type PendingAttachment } from './attachments.cjs';
import { KNOWLEDGE_SAVE_TOOL, KNOWLEDGE_TEXT_LIMIT } from './knowledge-contracts.cjs';
import type { AttachmentView, ManagementEvent, PendingSend } from './types.cjs';
// A knowledge LLM's entry waits here like a send; 保存 writes it to the knowledge store instead.
export type KnowledgeSaveResult = { ok: true; created: boolean } | { ok: false; code: string };
export type PendingSendsOptions = {
  dispatch(call: DispatchCall): Promise<DispatchResult>;
  emit(event: ManagementEvent): void;
  now: () => number;
  newId: () => string;
  attachments: Attachments;
  // Holds off a service update from 送信 until the send settled; throws while an update is pending.
  beginWork?: () => () => void;
  // Saves a confirmed knowledge entry for the session's bound workspace and source.
  saveKnowledge?: (sessionId: string, text: string) => Promise<KnowledgeSaveResult>;
};
// A waiting send as it is kept across a service restart: the text, and each file by path and digest (never its bytes).
export type SavedPending = {
  sendId: string; provider: PendingSend['provider']; toolName: string; text: string; createdAt: number;
  attempt: number; files: PendingAttachment[];
};
export type AttachResult = { ok: true } | { ok: false; code: string };
export type PendingSends = {
  // null while this session's previous send is still under way.
  offer(call: DispatchCall, provider: PendingSend['provider'], attachments?: PendingAttachment[]): PendingSend | null;
  attach(sessionId: string, sendId: string, paths: string[]): Promise<AttachResult>;
  detach(sessionId: string, sendId: string, attachmentId: string): AttachResult;
  confirm(sessionId: string, sendId: string, text: string, attachmentIds?: string[]): Promise<DispatchResult>;
  cancel(sessionId: string, sendId: string): boolean;
  discard(sessionId: string): void;
  list(): PendingSend[];
  // The waiting send to keep for a restart (none while one is being sent), and putting it back afterwards.
  saved(sessionId: string): SavedPending | null;
  restore(binding: DispatchBinding, saved: SavedPending): PendingSend;
};
// The tool that sends files, per service (see attachmentsSupported).
const fileTools: Partial<Record<PendingSend['provider'], string>> = { slack: 'slack__send_files' };
// attempt counts sends of this entry that definitely went nowhere; each new try needs its own ledger operation.
type Entry = { send: PendingSend; call: DispatchCall; files: PendingAttachment[]; attempt: number };
// File sends that certainly left nothing on the other side: the panel stays so the person can try again.
const notSent = new Set(['EXTENSION_UPDATE_REQUIRED', 'UPLOAD_FAILED', 'NOT_READY', 'TARGET_MISMATCH', 'PERMISSION_DENIED', 'PERMISSION_OFF', 'APPROVAL_EXPIRED']);
const operationFor = (entry: Entry) => (entry.attempt ? `${entry.send.sendId}-r${entry.attempt}` : entry.send.sendId);
const show = ({ sha256: _digest, ...visible }: PendingAttachment): AttachmentView => visible;
const failure = (code: string): { ok: false; code: string } => ({ ok: false, code });
const isKnowledge = (toolName: string): boolean => toolName === KNOWLEDGE_SAVE_TOOL;
// What a waiting entry may hold: knowledge takes the store's text limit and never files.
const limits = (provider: PendingSend['provider'], toolName: string) => {
  const files = !isKnowledge(toolName) && attachmentsSupported(provider);
  return { files, maxLength: isKnowledge(toolName) ? KNOWLEDGE_TEXT_LIMIT : sendLimit(provider), maxAttachments: files ? ATTACHMENT_MAX_FILES : 0, maxAttachmentBytes: files ? ATTACHMENT_MAX_BYTES : 0 };
};
const refusal = (error: unknown): string => `ATTACHMENT_${error instanceof Error ? error.message : 'NOT_FOUND'}`;
export function createPendingSends({ dispatch, emit, now, newId, attachments, beginWork = () => () => {}, saveKnowledge }: PendingSendsOptions): PendingSends {
  const entries = new Map<string, Entry>();
  const publish = (sessionId: string, send: PendingSend | null) => emit({ type: 'pending-send', sessionId, send });
  const drop = (sessionId: string) => {
    entries.delete(sessionId);
    publish(sessionId, null);
  };
  const store = (entry: Entry, files: PendingAttachment[]) => {
    const next: Entry = { ...entry, files, send: { ...entry.send, attachments: files.map(show) } };
    entries.set(entry.send.sessionId, next);
    publish(entry.send.sessionId, next.send);
  };
  const waiting = (sessionId: string, sendId: string): Entry | { ok: false; code: string } => {
    const entry = entries.get(sessionId);
    if (!entry || entry.send.sendId !== sendId) return failure('NOT_FOUND');
    if (entry.send.state === 'sending') return failure('ALREADY_SENDING');
    return entry;
  };
  // Sends a waiting entry; the caller already holds off updates.
  const send = async (entry: Entry, text: string): Promise<DispatchResult> => {
    const { sessionId, sendId } = entry.send;
    const sending: Entry = { ...entry, send: { ...entry.send, text, state: 'sending' } };
    entries.set(sessionId, sending);
    publish(sessionId, sending.send);
    if (isKnowledge(entry.send.toolName)) {
      let saved: KnowledgeSaveResult;
      try { saved = saveKnowledge ? await saveKnowledge(sessionId, text) : failure('KNOWLEDGE_UNAVAILABLE'); }
      catch { saved = failure('KNOWLEDGE_FAILED'); }
      if (entries.get(sessionId) === sending) drop(sessionId);
      const code = saved.ok ? (saved.created ? null : 'KNOWLEDGE_EXISTS') : saved.code;
      emit({ type: 'send-result', sessionId, sendId, ok: saved.ok, code });
      return saved.ok ? { ok: true, value: { content: [] } } : failure(saved.code);
    }
    let call: DispatchCall = { ...entry.call, operationId: operationFor(entry), arguments: { ...entry.call.arguments, text } };
    if (entry.files.length) {
      let data: string[];
      try { data = (await Promise.all(entry.files.map(file => attachments.readVerified(file)))).map(bytes => bytes.toString('base64')); }
      catch {
        // Nothing left the Mac: the panel stays up so the user can remove or re-add the file.
        if (entries.get(sessionId) === sending) {
          entries.set(sessionId, entry);
          publish(sessionId, entry.send);
        }
        return failure('ATTACHMENT_CHANGED');
      }
      call = {
        ...entry.call, operationId: operationFor(entry), toolName: fileTools[entry.send.provider] ?? entry.call.toolName,
        arguments: { text, files: entry.files.map(({ name, size, sha256 }) => ({ name, size, sha256 })) },
        payload: { data },
      };
    }
    let result: DispatchResult;
    // operationId = sendId lets the ledger recognise a retried confirmation.
    try { result = await dispatch(call); }
    catch { result = { ok: false, code: 'OUTCOME_UNKNOWN' }; }
    const code = result.ok ? null : typeof result.code === 'string' ? result.code : 'OUTCOME_UNKNOWN';
    if (entries.get(sessionId) === sending) {
      if (code && entry.files.length && notSent.has(code)) {
        // Keep the edited text and the files; the next try is a new ledger operation.
        const again: Entry = { ...entry, attempt: entry.attempt + 1, send: { ...entry.send, text } };
        entries.set(sessionId, again);
        publish(sessionId, again.send);
      } else drop(sessionId);
    }
    emit({ type: 'send-result', sessionId, sendId, ok: result.ok, code });
    return result;
  };
  return {
    offer(call, provider, files = []) {
      const sessionId = call.binding.sessionId;
      if (entries.get(sessionId)?.send.state === 'sending') return null;
      const text = typeof call.arguments.text === 'string' ? call.arguments.text : '';
      const { files: supported, maxLength, maxAttachments, maxAttachmentBytes } = limits(provider, call.toolName);
      const kept = supported ? files : [];
      const send: PendingSend = {
        sendId: newId(), sessionId, provider, toolName: call.toolName, text, maxLength, state: 'waiting', createdAt: now(),
        attachments: kept.map(show), maxAttachments, maxAttachmentBytes,
      };
      entries.set(sessionId, { send, call, files: kept, attempt: 0 });
      publish(sessionId, send);
      return send;
    },
    async attach(sessionId, sendId, paths) {
      const before = waiting(sessionId, sendId);
      if (!('send' in before)) return before;
      if (!limits(before.send.provider, before.send.toolName).files) return failure('ATTACHMENT_UNSUPPORTED');
      const added: PendingAttachment[] = [];
      for (const file of new Set(paths)) {
        try { added.push(await attachments.inspect(file, 'user', null)); }
        catch (error) { return failure(refusal(error)); }
      }
      // The send may have been replaced, cancelled or started while the files were read.
      const entry = waiting(sessionId, sendId);
      if (!('send' in entry)) return entry;
      // Paths are resolved, so a file reached twice (directly and through a link) is added once.
      const known = new Set(entry.files.map(file => file.path));
      const files = [...entry.files];
      for (const file of added) if (!known.has(file.path)) { known.add(file.path); files.push(file); }
      const over = attachments.checkLimits(files);
      if (over) return failure(`ATTACHMENT_${over}`);
      store(entry, files);
      return { ok: true };
    },
    detach(sessionId, sendId, attachmentId) {
      const entry = waiting(sessionId, sendId);
      if (!('send' in entry)) return entry;
      if (!entry.files.some(file => file.attachmentId === attachmentId)) return failure('NOT_FOUND');
      store(entry, entry.files.filter(file => file.attachmentId !== attachmentId));
      return { ok: true };
    },
    async confirm(sessionId, sendId, text, attachmentIds = []) {
      const entry = waiting(sessionId, sendId);
      if (!('send' in entry)) return entry;
      if (attachmentIds.join('\n') !== entry.files.map(file => file.attachmentId).join('\n')) return failure('ATTACHMENTS_CHANGED');
      if (!text.trim() && !entry.files.length) return failure('TEXT_EMPTY');
      if (text.length > entry.send.maxLength) return failure('TEXT_TOO_LONG');
      // Once it shows 送信中 the send is no longer saved for a restart, so no update may stop it from here on.
      let release: () => void;
      try { release = beginWork(); } catch { return failure('UPDATE_PENDING'); }
      try { return await send(entry, text); } finally { release(); }
    },
    cancel(sessionId, sendId) {
      const entry = entries.get(sessionId);
      if (!entry || entry.send.sendId !== sendId || entry.send.state === 'sending') return false;
      drop(sessionId);
      return true;
    },
    discard(sessionId) {
      if (entries.get(sessionId)?.send.state === 'waiting') drop(sessionId);
    },
    list: () => [...entries.values()].map(entry => entry.send),
    saved(sessionId) {
      const entry = entries.get(sessionId);
      if (!entry || entry.send.state !== 'waiting') return null;
      const { sendId, provider, toolName, text, createdAt } = entry.send;
      return {
        sendId, provider, toolName, text, createdAt, attempt: entry.attempt, files: entry.files,
      };
    },
    restore(binding, saved) {
      const { files: supported, maxLength, maxAttachments, maxAttachmentBytes } = limits(saved.provider, saved.toolName);
      const files = supported ? saved.files : [];
      const send: PendingSend = {
        sendId: saved.sendId, sessionId: binding.sessionId, provider: saved.provider, toolName: saved.toolName, text: saved.text,
        maxLength, state: 'waiting', createdAt: saved.createdAt, attachments: files.map(show), maxAttachments, maxAttachmentBytes,
      };
      const call: DispatchCall = { binding, toolName: saved.toolName, arguments: { text: saved.text } };
      entries.set(binding.sessionId, { send, call, files, attempt: saved.attempt });
      publish(binding.sessionId, send);
      return send;
    },
  };
}
