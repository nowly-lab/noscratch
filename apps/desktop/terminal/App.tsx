import {NativeUpdates} from "./NativeUpdates";
import { useEffect, useMemo, useRef, useState } from "react";
import { createSessionReconciler } from "./session-events.cjs";
import { requestId } from "./request-id";
import { createTransport } from "./transport";
import {TerminalPane} from "./TerminalPane";
import { SessionSidebar } from "./SessionSidebar";
import { isKnowledgeSave, SendBar, sendResultMessage } from "./SendBar";
import { groupSessions, llmName, resumedNotice } from "./session-groups";
import type { Command, PendingSend, ReplyMeta, Session, Transport } from "./types";
import "./styles.css";
const message = (e: object | string) => (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '').replace(/共有ランタイム/g,'Noscratch');
const TAB_CLOSED_COPY = "元のタブが閉じています。拡張のサイドパネルから会話を開き直してください。";
const connectionLabel = (connection: string): string =>
  connection === "ready" ? "接続済み"
    : connection === "update-pending" ? "更新の適用待ち"
    : connection === "stopped" ? "サーバー停止中"
    : connection === "upgrade-required" ? "ランタイムの更新が必要"
    : connection === "auth-failed" ? "認証エラー"
    : connection === "connecting" ? "接続中…"
    : "再接続待ち";
const without = <T,>(record: Record<string, T>, key: string): Record<string, T> => {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
};
// Mac app: sessions grouped by service on the left; the selected session's
// header, terminal and send confirmation on the right.
export function TerminalApp() {
  const [sessionReconciler] = useState(createSessionReconciler);
  // A session main asked to reveal before its session event arrived.
  const wanted = useRef("");
  const [transport, setTransport] = useState<Transport | null>(null),
    [connection, setConnection] = useState("connecting"),
    [sessions, setSessions] = useState<Session[]>([]),
    [replies, setReplies] = useState<ReplyMeta[]>([]),
    [pending, setPending] = useState<Record<string, PendingSend>>({}),
    // The last outcome per session, tied to the send it answers.
    [results, setResults] = useState<Record<string, { sendId: string; text: string }>>({}),
    [sending, setSending] = useState(""),
    [selected, setSelected] = useState(""),
    [error, setError] = useState(""),
    [cwd, setCwd] = useState(""),
    [busy, setBusy] = useState(false),
    [now, setNow] = useState(() => Date.now()),
    // The service instance whose 「再開しました」 notice the person closed.
    [noticeClosed, setNoticeClosed] = useState("");
  // Provider per send, kept after the pending send is dropped so its result reads right.
  const sendKinds = useRef(new Map<string, Pick<PendingSend, "provider" | "toolName">>());
  const remember = (sends: PendingSend[]) => { for (const send of sends) sendKinds.current.set(send.sendId, send); };
  const active = sessions.find((s) => s.id === selected),
    local = window.noscratch;
  const groups = useMemo(() => groupSessions(sessions, replies), [sessions, replies]);
  const activeMeta = active ? replies.find(meta => meta.sessionId === active.id && meta.generation === active.generation) ?? null : null;
  const activeSend = active ? pending[active.id] ?? null : null;
  const lastResult = active ? results[active.id] : undefined;
  const activeResult = lastResult && (!activeSend || activeSend.sendId === lastResult.sendId) ? lastResult.text : null;
  const pendingIds = useMemo(() => new Set(Object.keys(pending)), [pending]);
  const notice = useMemo(() => resumedNotice(sessions, replies), [sessions, replies]);
  const serviceId = transport?.identity.appId ?? "";
  async function run(command: Command) {
    if (!transport) throw Error("接続待ちです");
    const response = await transport.request(command);
    if (!response.ok) throw Error(response.message);
    return response.value;
  }
  useEffect(() => {
    let stopped = false,
      cleanup = () => {};
    void createTransport()
      .then((t) => {
        if (stopped) {
          t.close();
          return;
        }
        setTransport(t);
        setCwd(t.identity.cwd);
        const refresh = async () => {
          try {
            const appId = t.identity.appId;
            // Reply directory and pending sends exist only on the Mac app's management connection.
            const [r, directory] = await Promise.all([
              t.request({ op: "list", appId }),
              local ? t.request({ op: "reply-list", appId }) : null,
            ]);
            if (stopped || appId !== t.identity.appId) return;
            if (directory?.ok && directory.value && "replies" in directory.value) {
              setReplies(directory.value.replies);
              remember(directory.value.pending);
              setPending(Object.fromEntries(directory.value.pending.map(send => [send.sessionId, send])));
            }
            if (r.ok && r.value && "sessions" in r.value) {
              const listed = r.value.sessions;
              setSessions(() => sessionReconciler.filter(appId, listed));
            }
          } catch (e) {
            setError(message(e as Error));
          }
        };
        const off = t.subscribe((e) => {
          if (e.type === 'session' || e.type === 'removed') {
            const appId = t.identity.appId;
            // Record synchronously: React may defer this state updater beyond
            // the arrival of a successful create/reply/list response.
            sessionReconciler.recordRemoval(appId, e);
            setSessions(old => sessionReconciler.applyEvent(appId, old, e));
            if (e.type === 'removed') {
              setReplies(old => old.filter(meta => meta.sessionId !== e.sessionId || meta.generation !== e.generation));
              setPending(old => without(old, e.sessionId));
              setResults(old => without(old, e.sessionId));
            }
          } else if (e.type === 'reply-meta') {
            setReplies(old => [...old.filter(meta => meta.sessionId !== e.meta.sessionId), e.meta]);
          } else if (e.type === 'pending-send') {
            const send = e.send;
            if (send) remember([send]);
            setPending(old => send ? { ...old, [e.sessionId]: send } : without(old, e.sessionId));
          } else if (e.type === 'send-result') {
            const kind = sendKinds.current.get(e.sendId);
            setResults(old => ({ ...old, [e.sessionId]: { sendId: e.sendId, text: sendResultMessage(e.ok, e.code, kind?.provider, !!kind && isKnowledgeSave(kind)) } }));
          }
        });
        const state = t.onState((s) => {
          setConnection(s);
          if (s === "ready") {
            setCwd(old => old || t.identity.cwd);
            void refresh();
          } else setSessions((old) => old.map((x) => ({ ...x, controller: null })));
        });
        cleanup = () => {
          off();
          state();
          t.close();
        };
      })
      .catch((e) => setError(message(e)));
    return () => {
      stopped = true;
      cleanup();
    };
  }, []);
  useEffect(() => {
    const target = wanted.current;
    if (target && sessions.some(session => session.id === target)) {
      wanted.current = "";
      setSelected(target);
      return;
    }
    const first = groups.flatMap(group => group.rows)[0]?.session.id || '';
    setSelected(old => sessions.some(session => session.id === old) ? old : first);
  }, [sessions]);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const choose = (sessionId: string) => {
    if (sessionId === selected) return;
    if (active && transport)
      void run({ op: "release", appId: transport.identity.appId, sessionId: active.id, generation: active.generation }).catch(() => {});
    if (!sessions.some(session => session.id === sessionId)) wanted.current = sessionId;
    else setSelected(sessionId);
  };
  const chooseRef = useRef(choose); chooseRef.current = choose;
  useEffect(() => local?.onSelect?.(sessionId => chooseRef.current(sessionId)), [local]);
  const attempt = async (fn: () => Promise<void>) => {
    setError("");
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(message(e as Error));
    } finally {
      setBusy(false);
    }
  };
  const stop = () =>
    attempt(async () => {
      if (!active || !transport) return;
      await run({ op: "stop", appId: transport.identity.appId, sessionId: active.id, generation: active.generation, requestId: requestId() });
    });
  const openTab = () =>
    attempt(async () => {
      if (!active || !local?.focusTab) return;
      const result = await local.focusTab(active.id);
      if (!result.ok) throw Error(result.code === "TAB_CLOSED" ? TAB_CLOSED_COPY : result.message);
    });
  const confirmSend = (send: PendingSend, text: string, attachmentIds: string[]) => {
    if (!transport || sending) return;
    setSending(send.sessionId);
    void transport.request({ op: "pending-send-confirm", appId: transport.identity.appId, sessionId: send.sessionId, sendId: send.sendId, text, attachmentIds })
      .then(result => ({ ok: result.ok, text: sendResultMessage(result.ok, result.ok ? null : result.code, send.provider, isKnowledgeSave(send)) }))
      .catch(() => ({ ok: false, text: sendResultMessage(false, "OUTCOME_UNKNOWN", send.provider, isKnowledgeSave(send)) }))
      // The service's send-result arrives first and carries the code (KNOWLEDGE_EXISTS); a success never replaces it.
      .then(({ ok, text }) => setResults(old => ok && old[send.sessionId]?.sendId === send.sendId ? old : ({ ...old, [send.sessionId]: { sendId: send.sendId, text } })))
      .finally(() => setSending(""));
  };
  // The runtime answers with the updated pending send as an event; only failures need words here.
  const changeFiles = async (command: Command): Promise<string | null> => {
    if (!transport) return null;
    try {
      const result = await transport.request(command);
      return result.ok ? null : result.message;
    } catch (e) {
      return message(e instanceof Error ? e : String(e));
    }
  };
  // The preload hands over whatever main returned; keep only paths.
  const pickedPaths = (value: string[] | undefined): string[] => (Array.isArray(value) ? value.filter((path): path is string => typeof path === "string") : []);
  const filePicker = local?.chooseFiles && local.pathForFile
    ? { choose: async () => pickedPaths(await local.chooseFiles?.()), pathFor: (file: File) => local.pathForFile?.(file) ?? "" }
    : undefined;
  const cancelSend = (send: PendingSend) =>
    attempt(async () => {
      if (!transport) return;
      await run({ op: "pending-send-cancel", appId: transport.identity.appId, sessionId: send.sessionId, sendId: send.sendId });
      setPending(old => old[send.sessionId]?.sendId === send.sendId ? without(old, send.sessionId) : old);
    });
  return (
    <main className={local ? "app native" : "app"}>
      <SessionSidebar groups={groups} pending={pendingIds} selected={selected} now={now} onSelect={choose} />
      <section className="workspace">
        <header className="session-header">
          <div className="session-heading">
            {active ? <>
              <strong className="session-title">{activeMeta?.conversationLabel ?? active.title}</strong>
              {activeMeta && activeMeta.workspaceName !== activeMeta.conversationLabel && <span className="session-workspace">{activeMeta.workspaceName}</span>}
              {activeMeta && <span className="llm-chip">{llmName(activeMeta.llm)}</span>}
            </> : <strong className="session-title muted">Noscratch</strong>}
          </div>
          {active && (
            <div className="header-actions">
              {activeMeta && local?.focusTab && <button disabled={busy} onClick={() => void openTab()}>元のタブを開く</button>}
              <button className="danger" disabled={busy || connection !== "ready"} onClick={() => void stop()}>
                {active.state === "running" ? "終了" : "閉じる"}
              </button>
            </div>
          )}
        </header>
        {notice && noticeClosed !== serviceId && (
          <div role="status" className="resumed-notice">
            <span>{notice}</span>
            <button onClick={() => setNoticeClosed(serviceId)}>閉じる</button>
          </div>
        )}
        {local && <NativeUpdates bridge={local} />}
        {["stopped", "upgrade-required", "auth-failed"].includes(connection) && (
          <div role="status" className="error">
            {connection === "stopped"
              ? "サーバーを停止しています。Noscratch のサーバーを起動してから再接続してください。"
              : connection === "upgrade-required"
                ? "Noscratch と拡張機能を更新してから再接続してください。"
                : "ローカル接続の認証を確認できません。Noscratch の接続設定を修復してから再接続してください。"}
          </div>
        )}
        {error && (
          <div role="alert" className="error">
            {error}
            <button onClick={() => setError("")}>閉じる</button>
          </div>
        )}
        <div className="terminal-area">
          {transport &&
            sessions.map((s) => (
              <TerminalPane
                key={s.id + transport.identity.appId + connection}
                transport={transport}
                session={s}
                active={s.id === selected}
                report={setError}
                readOnly={false}
                covered={activeSend?.sessionId === s.id}
              />
            ))}
          {!active && (
            <div className="empty">
              <span className="empty-mark" aria-hidden="true">›_</span>
              <h1>Chrome拡張からLLMを起動できます</h1>
              <p>返信したいメッセージの「自分のLLMで安全に送信」を押すと、ここに表示されます。</p>
            </div>
          )}
          {/* While a send waits, the confirmation replaces the terminal view; the
              terminal stays mounted underneath at its size (no PTY resize). */}
          {activeSend && (
            <SendBar
              key={activeSend.sendId}
              send={activeSend}
              busy={sending === activeSend.sessionId}
              result={activeResult}
              label={activeMeta?.conversationLabel}
              files={filePicker}
              onConfirm={(text, attachmentIds) => confirmSend(activeSend, text, attachmentIds)}
              onCancel={() => cancelSend(activeSend)}
              onAttach={paths => changeFiles({ op: "pending-send-attach", appId: transport?.identity.appId ?? "", sessionId: activeSend.sessionId, sendId: activeSend.sendId, paths })}
              onDetach={file => changeFiles({ op: "pending-send-detach", appId: transport?.identity.appId ?? "", sessionId: activeSend.sessionId, sendId: activeSend.sendId, attachmentId: file.attachmentId })}
            />
          )}
        </div>
        {!activeSend && activeResult && <p className="send-result standalone" role="status">{activeResult}</p>}
        <footer>
          <span className={"connection" + (connection === "ready" ? " ready" : "")}>{connectionLabel(connection)}</span>
          <span className="footer-cwd" title={active?.cwd || cwd}>{active?.cwd || "ターミナルはこの Mac 上で実行されます"}</span>
        </footer>
      </section>
    </main>
  );
}
