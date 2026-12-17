import { useEffect, useId, useRef, useState, type DragEvent } from "react";
import type { AttachmentView, PendingSend } from "./types";

export const SEND_OK = "送信しました";
// X only opens its compose screen; the user still presses ポストする there.
export const X_COMPOSE_OPENED = "投稿画面を開きました。Xで内容を確認し「ポストする」を押してください。";
// Gmail accepted the mail; it can still be undone in Gmail while its undo notice shows.
export const GMAIL_SENT = "送信しました。Gmail の「元に戻す」が出ている間は Gmail で取り消せます。";
export const OUTCOME_UNKNOWN_COPY = "送れたか分かりません。相手の画面で確認してください。自動では送り直しません。";
// Failures where nothing left the Mac or reached the other side, in words the user can act on.
const NOT_SENT_COPY: Record<string, string> = {
  UPLOAD_FAILED: "ファイルを送れませんでした。何も送られていません。もう一度「送信」を押せます。",
  PERMISSION_DENIED: "Chrome 拡張で送信が許可されませんでした。何も送っていません。",
  PERMISSION_OFF: "Chrome 拡張でこのサービスのツールがオフです。何も送っていません。",
  APPROVAL_EXPIRED: "Chrome 拡張での確認が時間切れになりました。何も送っていません。",
  ATTACHMENT_CHANGED: "添付ファイルの中身が変わったか、見つかりません。何も送っていません。",
  ATTACHMENTS_CHANGED: "添付ファイルが変わりました。確認し直してから送信してください。",
  EXTENSION_UPDATE_REQUIRED: "ファイルを送るには Chrome 拡張の更新が必要です。何も送っていません。",
};
export const KNOWLEDGE_SAVED = "ナレッジに保存しました";
export const KNOWLEDGE_EXISTS_COPY = "保存済みのナレッジです";
// A knowledge LLM's entry waits in this panel like a send; 保存 writes it to knowledge.
export const isKnowledgeSave = (send: Pick<PendingSend, "toolName">): boolean => send.toolName === "knowledge__save";
export function sendResultMessage(ok: boolean, code: string | null, provider: PendingSend["provider"] | undefined, knowledge = false): string {
  if (knowledge) return ok ? (code === "KNOWLEDGE_EXISTS" ? KNOWLEDGE_EXISTS_COPY : KNOWLEDGE_SAVED) : `ナレッジを保存できませんでした（${code ?? "UNKNOWN"}）`;
  if (ok) return provider === "x" ? X_COMPOSE_OPENED : provider === "gmail" ? GMAIL_SENT : SEND_OK;
  if (code === "OUTCOME_UNKNOWN") return OUTCOME_UNKNOWN_COPY;
  return (code && NOT_SENT_COPY[code]) ?? `送れませんでした（${code ?? "UNKNOWN"}）`;
}

const SERVICE_NAMES: Record<PendingSend["provider"], string> = { slack: "Slack", chatwork: "Chatwork", gmail: "Gmail", x: "X", teams: "Teams" };
export function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${Number((bytes / (1024 * 1024)).toFixed(1))} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}
// What the panel needs from the Mac app to add files; absent in a plain browser.
export type FilePicker = { choose(): Promise<string[]>; pathFor(file: File): string };

// Panel drawn over the terminal area while a send waits: the text the LLM
// asked to send, filling the panel, editable,
// sent only when the user presses 送信 (or ⌘Enter). X opens its compose
// screen instead; the final 「ポストする」 is pressed on X.
export function SendBar({ send, busy, result, label, files, onConfirm, onCancel, onAttach, onDetach }: {
  send: PendingSend;
  busy: boolean;
  result: string | null;
  label?: string;
  files?: FilePicker;
  onConfirm(text: string, attachmentIds: string[]): void;
  onCancel(): Promise<void> | void;
  // Each resolves to an error message to show, or null.
  onAttach(paths: string[]): Promise<string | null>;
  onDetach(attachment: AttachmentView): Promise<string | null>;
}) {
  const [text, setText] = useState(send.text);
  const knowledge = isKnowledgeSave(send);
  // The panel stays up until the cancel request answers; ignore a second one meanwhile
  // (a ref, because two key presses can arrive before React re-renders). A failed
  // cancel leaves the panel up and can be retried.
  const [cancelling, setCancelling] = useState(false);
  const cancelInFlight = useRef(false);

  const [fileError, setFileError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  useEffect(() => setText(send.text), [send.sendId]);
  const sending = busy || send.state === "sending";
  const over = text.length > send.maxLength;
  const attachable = send.maxAttachments > 0 && !!files;
  const attached = send.attachments;
  const disabled = sending || over || (!text.trim() && !attached.length);
  const confirm = (): void => { if (!disabled && !cancelling) onConfirm(text, attached.map(file => file.attachmentId)); };
  const attach = async (paths: string[]): Promise<void> => {
    if (!paths.length || sending) return;
    setFileError(await onAttach(paths));
  };
  const detach = async (file: AttachmentView): Promise<void> => {
    if (sending) return;
    setFileError(await onDetach(file));
  };
  const dropped = (event: DragEvent<HTMLElement>): void => {
    if (!attachable || !files) return;
    event.preventDefault();
    setDragging(false);
    void attach(Array.from(event.dataTransfer.files, file => files.pathFor(file)).filter(Boolean));
  };
  const total = attached.reduce((sum, file) => sum + file.size, 0);
  const cancel = (): void => {
    if (sending || cancelInFlight.current) return;
    cancelInFlight.current = true;
    setCancelling(true);
    void Promise.resolve(onCancel()).finally(() => { cancelInFlight.current = false; setCancelling(false); });
  };
  const headingId = useId();
  const panel = useRef<HTMLElement>(null);
  // The panel covers the terminal: take the keyboard on the panel itself, so a
  // keystroke typed for the LLM as the panel appears reaches neither the hidden
  // terminal nor the message that is about to be sent.
  useEffect(() => { panel.current?.focus(); }, [send.sendId]);
  return (
    <section
      ref={panel}
      className="send-bar"
      tabIndex={-1}
      aria-labelledby={headingId}
      data-dragging={dragging || undefined}
      onDragOver={event => { if (attachable && event.dataTransfer.types.includes("Files")) { event.preventDefault(); setDragging(true); } }}
      onDragLeave={event => { if (event.currentTarget === event.target) setDragging(false); }}
      onDrop={dropped}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter" && event.metaKey) { event.preventDefault(); confirm(); }
        else if (event.key === "Escape") { event.preventDefault(); cancel(); }
      }}
    >
      <div className="send-heading">
        <strong id={headingId}>{knowledge ? `ナレッジの保存${label ? ` · ${label}` : ""}` : `送信の確認${label ? ` · ${label} へ返信` : ""}`}</strong>
        <span className={"send-count" + (over ? " over" : "")}>{text.length} / {send.maxLength}</span>
      </div>
      <div className="send-body">
        <textarea
          aria-label={knowledge ? "保存するナレッジ" : "送信する本文"}
          value={text}
          readOnly={sending}
          onChange={event => setText(event.target.value)}
        />
      </div>
      {attached.length > 0 && (
        <ul className="attachment-list" aria-label="添付ファイル">
          {attached.map(file => (
            <li key={file.attachmentId} className="attachment-chip" title={file.path}>
              <span className="attachment-icon" aria-hidden="true">▤</span>
              <span className="attachment-text">
                <span className="attachment-name">{file.name}</span>
                <span className="attachment-size">{formatSize(file.size)}</span>
                {file.source === "llm" && <span className="attachment-source">LLM</span>}
                <span className="attachment-path">{file.path}</span>
              </span>
              <button className="attachment-remove" aria-label={`${file.name} を外す`} disabled={sending} onClick={() => void detach(file)}>×</button>
            </li>
          ))}
        </ul>
      )}
      {!knowledge && <div className="attachment-bar">
        <button disabled={!attachable || sending || attached.length >= send.maxAttachments} onClick={() => { if (files) void files.choose().then(attach); }}>ファイルを追加</button>
        {attachable
          ? <span className="attachment-total">{attached.length} ファイル · {formatSize(total)} / {formatSize(send.maxAttachmentBytes)} · 最大{send.maxAttachments}ファイル</span>
          : <span className="attachment-note">{send.maxAttachments > 0 ? "このアプリではファイルを選べません" : `${SERVICE_NAMES[send.provider]} ではまだ添付できません`}</span>}
      </div>}
      {fileError && <p className="attachment-error" role="alert">{fileError}</p>}
      {dragging && <div className="attachment-drop" aria-hidden="true">ここにドロップして添付</div>}
      {result && <p className="send-result" role="status">{result}</p>}
      <div className="send-footer">
        <p className="send-hint">{knowledge ? "⌘Enterで保存" : "⌘Enterで送信"} · escで取り消し</p>
        <div className="send-actions">
          <button onClick={cancel} disabled={sending || cancelling}>取り消し</button>
          <button className="primary" onClick={confirm} disabled={disabled}>
            {knowledge ? "保存" : send.provider === "x" ? "Xの投稿画面を開く" : "送信"}
          </button>
        </div>
      </div>
    </section>
  );
}
