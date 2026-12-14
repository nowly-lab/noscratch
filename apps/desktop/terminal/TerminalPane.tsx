import {useEffect,useRef,useState} from "react";
import {Terminal} from "@xterm/xterm";
import {FitAddon} from "@xterm/addon-fit";
import {theme} from "@slack-terminal/runtime/terminal-theme";
import {onUserData} from "@slack-terminal/runtime/user-input";
import {installSelection,installActivity,createInteractionLimiter} from "./terminal-interaction.cjs";
import type {Command,Session,Snapshot,Transport,TerminalEvent} from "./types";
import "@xterm/xterm/css/xterm.css";
const message=(e:object|string)=>(e instanceof Error?e.message:String(e));
export function TerminalPane({
  transport,
  session,
  active,
  report,
  readOnly,
  covered = false,
}: {
  transport: Transport;
  session: Session;
  active: boolean;
  report: (text: string) => void;
  readOnly: boolean;
  // True while the send confirmation is drawn over this pane: the pane is
  // inert (no Tab, typing or screen reader) and never takes focus.
  covered?: boolean;
}) {
  const [selectionText, setSelectionText] = useState("");
  const copySelection = useRef<(() => void) | null>(null);
  const root = useRef<HTMLDivElement>(null),
    live = useRef(session),
    visible = useRef(active),
    focusPane = useRef<(() => void) | null>(null),
    hiddenBySend = useRef(covered);
  live.current = session;
  visible.current = active;
  hiddenBySend.current = covered;
  useEffect(() => {
    if (active && !covered) focusPane.current?.();
  }, [active, covered]);
  useEffect(() => {
    if (!root.current) return;
    const terminal = new Terminal({
        cols: session.cols,
        rows: session.rows,
        fontSize: 13,
        fontFamily: "Menlo, monospace",
        cursorBlink: !readOnly,
        disableStdin: readOnly,
        scrollback: 2000,
        theme,
      }),
      fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(root.current);
    if (readOnly && terminal.textarea) terminal.textarea.readOnly = true;
    const selection = installSelection(terminal);
    const selectionChanged = terminal.onSelectionChange(() => setSelectionText(terminal.getSelection()));
    copySelection.current = () => {
      const text = terminal.getSelection();
      if (text) { interaction(); void navigator.clipboard.writeText(text).catch(() => report("コピーできませんでした。選択したまま⌘Cを押してください。")); }
    };
    const focus = () => {
      if (visible.current && !readOnly && document.hasFocus() && !hiddenBySend.current && !document.querySelector("form")) {
        terminal.focus();
        void activate();
      }
    };
    focusPane.current = focus;
    window.addEventListener("focus", focus);
    const releaseOnBlur = () => {
      // Release even before the asynchronous ownership event arrives.
      // The manager ignores release from a connection that does not own it.
      if (!readOnly && visible.current)
        void transport
          .request({
            op: "release",
            appId: transport.identity.appId,
            sessionId: session.id,
            generation: session.generation,
          })
          .catch(() => {});
    };
    window.addEventListener("blur", releaseOnBlur);
    let disposed = false,
      hydrating = true,
      sequence = 0,
      pending: TerminalEvent[] = [],
      refreshing = false,
      again = false;
    const target = {
      appId: transport.identity.appId,
      sessionId: session.id,
      generation: session.generation,
    };
    const request = async (c: Command) => {
      const r = await transport.request(c);
      if (!r.ok) throw Error(r.message);
      return r.value;
    };
    const draw = (e: TerminalEvent) => {
      if (e.type !== "output" || e.sequence <= sequence) return;
      if (e.sequence !== sequence + 1) {
        void refresh();
        return;
      }
      sequence = e.sequence;
      terminal.write(e.data);
    };
    async function refresh() {
      if (refreshing) {
        again = true;
        return;
      }
      refreshing = true;
      hydrating = true;
      try {
        const value = (await request({ op: "attach", ...target })) as Snapshot;
        if (disposed) return;
        sequence = value.sequence;
        terminal.resize(value.session.cols, value.session.rows);
        terminal.reset();
        await new Promise<void>((resolve) => terminal.write(value.ansi, resolve));
        const buffered = pending;
        pending = [];
        hydrating = false;
        buffered.forEach(draw);
        focus();
      } catch (e) {
        report(message(e as Error));
      } finally {
        refreshing = false;
        if (again && !disposed) {
          again = false;
          void refresh();
        }
      }
    }
    const off = transport.subscribe((e) => {
      if (e.type !== "output" && e.type !== "reset") return;
      if (e.sessionId !== session.id || e.generation !== session.generation) return;
      if (e.type === "reset") {
        void refresh();
        return;
      }
      if (hydrating) pending.push(e);
      else draw(e);
    });
    const input = onUserData(terminal, (data: string) => {
      if (readOnly || hydrating || !visible.current || !document.hasFocus() || live.current.state !== "running") return;
      void request({ op: "input", ...target, data }).catch((e) => report(message(e)));
    });
    const dimensions = () => {
      // A hidden extension iframe can still have an active pane while computed
      // layout is unavailable. FitAddon then returns NaN, which JSON turns into
      // null; never send that as a resize to the strict runtime boundary.
      if (!root.current?.getClientRects().length) return null;
      const d = fit.proposeDimensions();
      if (!d || !Number.isInteger(d.cols) || !Number.isInteger(d.rows)) return null;
      return { cols: Math.min(300, Math.max(2, d.cols)), rows: Math.min(150, Math.max(1, d.rows)) };
    };
    const resize = () => {
      if (readOnly || !visible.current || !document.hasFocus() || live.current.controller !== transport.identity.clientId) return;
      const d = dimensions();
      if (d) {
        const { cols, rows } = d;
        if (cols !== live.current.cols || rows !== live.current.rows)
          void request({ op: "resize", ...target, cols, rows }).catch((e) => report(message(e)));
      }
    };
    let activating = false;
    async function activate() {
      if (readOnly || activating || hydrating || !visible.current || !document.hasFocus() || live.current.state !== "running") return;
      activating = true;
      try {
        if (live.current.controller !== transport.identity.clientId) await request({op:"control", ...target});
        // The panel may close or lose focus while ownership is in flight.
        if (disposed || hydrating || !visible.current || !document.hasFocus() || live.current.state !== "running") return;
        const d = dimensions();
        if (d) {
          const { cols, rows } = d;
          if (cols !== live.current.cols || rows !== live.current.rows) await request({op:"resize", ...target,cols,rows});
        }
      } catch(e) { report(message(e as Error)); } finally { activating = false; }
    }
    const interactionLimiter = createInteractionLimiter(() => {
      if (!disposed && visible.current && document.hasFocus()) void request({op:'interaction', ...target}).catch(() => {});
    });
    function interaction() {
      if (visible.current && document.hasFocus()) interactionLimiter.notify();
    }
    const activity = installActivity(terminal, root.current, interaction);
    const wheelFocus = () => { if (visible.current) { terminal.focus(); void activate(); } };
    root.current.addEventListener("wheel", wheelFocus, {capture:true, passive:true});
    const element = root.current;
    const observer = new ResizeObserver(resize);
    observer.observe(root.current);
    const timer = setInterval(() => {
      if (visible.current) {
        terminal.options.disableStdin = readOnly || live.current.state !== "running";
        resize();
      }
    }, 500);
    void refresh();
    return () => {
      disposed = true;
      off();
      observer.disconnect();
      clearInterval(timer);
      window.removeEventListener("focus", focus);
      window.removeEventListener("blur", releaseOnBlur);
      focusPane.current = null;
      element.removeEventListener("wheel", wheelFocus, true);
      activity.dispose(); interactionLimiter.dispose(); selection.dispose(); selectionChanged.dispose(); copySelection.current = null;
      input.dispose();
      terminal.dispose();
      void request({ op: "detach", ...target }).catch(() => {});
    };
  }, [transport, session.id, session.generation, readOnly]);
  return (
    <div className="terminal-pane" hidden={!active} inert={covered}>
      <div className="terminal-actions">
        <button disabled={!selectionText} onMouseDown={e => e.preventDefault()} onClick={() => copySelection.current?.()}>選択部分をコピー</button>
        <span>ドラッグで選択 · ⌘Cでコピー</span>
      </div>
      <div className="terminal-screen" ref={root} aria-label={`Terminal ${session.title}`} />
    </div>
  );
}
