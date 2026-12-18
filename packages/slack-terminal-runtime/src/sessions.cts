import {defaultPreferences} from './reply-preferences.cjs';
import { randomUUID } from "node:crypto";
import { statSync, realpathSync } from "node:fs";
import { Terminal } from "@xterm/headless";
import { SerializeAddon } from "@xterm/addon-serialize";
import { Command, Response, Event } from "./contracts.cjs";
import { installColorQueries } from "./terminal-theme.cjs";
import { createOutputFramer } from "./output-framer.cjs";
import { createActivity, recordActivity as updateActivity, idleState, type ActivityState } from './activity.cjs';
import { BoundTarget } from './reply-contracts.cjs';
import { equalTarget } from './reply-bindings.cjs';
import { spawnClaudeProcess } from './claude-process.cjs';
import { OUTBOX_PLACEHOLDER, OUTBOX_SHELL_PLACEHOLDER, outboxShellLines, type OutboxFiles } from './outbox.cjs';
import { errorCode, errorMessage } from './errors.cjs';
import type { KnowledgeSource } from './knowledge-contracts.cjs';
import type {
  Activity, BoundTarget as BoundTargetValue, Command as CommandValue, Conversation, Disposable, Failure, Llm, McpCredential, Pty,
  ReplyRole, Response as ResponseValue, RuntimeDiagnostic, Session, SpawnPty, SpawnReply, TeardownPhase, TerminalEvent,
} from './types.cjs';
// knowledge: set for an LLM that writes a knowledge entry (no send tools; saves through knowledge__save).
export type SessionBinding = Readonly<{ sessionId: string; target: Readonly<BoundTargetValue>; credentialRef: string; tabId?: number; knowledge?: Readonly<KnowledgeSource> }>;
export type BindingInput = { target: BoundTargetValue; credentialRef: string; tabId?: number; knowledge?: KnowledgeSource };
// An MCP credential, or in no-MCP mode an outbox the LLM writes to instead (outbox.cts).
export type ReplyCredential = { mcp?: McpCredential; outbox?: OutboxFiles; dispose(): void };
// What a reply needs to start again in the same conversation after the service restarts.
export type RestorableReply = {
  sessionId: string; title: string; cwd: string; llm: Llm; roles: ReplyRole[]; conversationId: string;
  target: Readonly<BoundTargetValue>; tabId: number; principal: string; knowledge?: KnowledgeSource;
};
export type RestoreRequest = { sessionId: string; conversation: Conversation };
// A reply whose LLM printed nothing for this long is taken as not writing an answer (Claude reports no turns).
export const QUIET_MS = 60_000;
export type UpdateAdmission = { status: 'busy'; code: 'BUSY' } | { status: 'ready' };
export type SessionManagerOptions = {
  spawn: SpawnPty;
  shell: string;
  cwd: string;
  replayLimit?: number;
  maxSessions?: number;
  codex?: string;
  spawnReply?: SpawnReply;
  prepareReply?: (binding: SessionBinding & { principal: string }) => ReplyCredential | undefined;
  now?: () => number;
  onDiagnostic?: (diagnostic: RuntimeDiagnostic) => void;
  // False while the running replies are not safely saved (restoring, or the last save failed): updates wait.
  canUpdate?: () => boolean;
  // A reply changed what it resumes with (its LLM conversation id or its tab) without a session event.
  onReplyChange?: () => void;
};
type HistoryEntry = { sequence: number; data: string };
type LiveSession = Session & {
  history: HistoryEntry[];
  bytes: number;
  terminal: Terminal;
  serializer: SerializeAddon;
  pending: Promise<void>;
  frame: ((data: string) => string) | null;
  queuedBytes: number;
  removed: boolean;
  disposables: (Disposable | void)[];
  activity: ActivityState;
  binding: SessionBinding | null;
  replyRoles: ReplyRole[];
  replyPrincipal: string | null;
  llm: Llm | null;
  lastOutputAt: number;
  pty: Pty;
};
type CleanupStep = { phase: TeardownPhase; retry: boolean; run: () => void | Promise<void> };
type CleanupEntry = { sessionId: string; generation: string; steps: CleanupStep[] };
const disposable = (listener: Disposable | void): listener is Disposable =>
  typeof listener === 'object' && listener !== null && typeof listener.dispose === 'function';
const trimOldest = <K, V>(map: Map<K, V>, limit: number) => {
  while (map.size > limit) {
    const oldest = map.keys().next();
    if (oldest.done) return;
    map.delete(oldest.value);
  }
};
export function createSessionManager({ spawn, shell, cwd, replayLimit = 256 * 1024, maxSessions = 24, codex = "codex", spawnReply, prepareReply, now = Date.now, onDiagnostic = diagnostic => console.error('[noscratch-runtime]', diagnostic), canUpdate = () => true, onReplyChange = () => {} }: SessionManagerOptions) {
  const appId = randomUUID(),
    sessions = new Map<string, LiveSession>(),
    receipts = new Map<string, { hash: string; result: ResponseValue }>(),
    listeners = new Set<(event: TerminalEvent) => void>(),
    epochs = new Map<string, number>(),
    diagnosticRecords = new Map<string, RuntimeDiagnostic>(),
    pendingCleanup = new Map<string, CleanupEntry>();
  let queue: Promise<void> = Promise.resolve(),
    closing = false,
    updating = false,
    preparing = 0;
  const emit = (event: TerminalEvent) => {
    Event.parse(event);
    for (const fn of listeners) fn(event);
  };
  const view = (s: LiveSession): Session => ({
    id: s.id,
    generation: s.generation,
    title: s.title,
    cwd: s.cwd,
    state: s.state,
    exitCode: s.exitCode,
    controller: s.controller,
    cols: s.cols,
    rows: s.rows,
    sequence: s.sequence,
  });
  const fail = (code: string, message: string): Failure => ({ ok: false, code, message });
  const changed = (s: LiveSession) => { if (sessions.get(s.id) === s) emit({ type: "session", session: view(s) }); };
  const serialize = <T,>(run: () => T | Promise<T>): Promise<T> => {
    const task = queue.then(run);
    queue = task.then(() => {}, () => {});
    return task;
  };
  const activity = (sessionId: string, type: Activity, atMs: number) => {
    const s = sessions.get(sessionId);
    if (s) {
      updateActivity(s.activity, type, atMs);
      if (s.activity.tracked) diagnosticRecords.delete(sessionId);
    }
  };
  const reportFailure = (entry: CleanupEntry, phase: TeardownPhase, error: unknown) => {
    const diagnostic: RuntimeDiagnostic = {code:'TEARDOWN_FAILED',sessionId:entry.sessionId,generation:entry.generation,phase,message:error instanceof Error ? error.message : String(error)};
    diagnosticRecords.set(entry.sessionId + ':' + phase, diagnostic);
    trimOldest(diagnosticRecords, 128);
    // A diagnostic consumer must never prevent remaining resources being freed.
    try { onDiagnostic(diagnostic); } catch { /* Stored diagnostics remain observable. */ }
  };
  const cleanupOwned = async (entry: CleanupEntry) => {
    const remaining: CleanupStep[] = [];
    for (const step of entry.steps) {
      try { await step.run(); }
      catch (error) {
        reportFailure(entry, step.phase, error);
        if (step.retry) remaining.push(step);
      }
    }
    entry.steps = remaining;
    if (!remaining.length) pendingCleanup.delete(entry.sessionId);
  };
  const remove = async (s: LiveSession, reason: 'idle' | 'stopped') => {
    if (sessions.get(s.id) !== s) return;
    sessions.delete(s.id);
    diagnosticRecords.delete(s.id);
    s.removed = true;
    s.controller = null;
    const {pty, terminal, pending} = s;
    const entry: CleanupEntry = {sessionId:s.id,generation:s.generation,steps:[
      ...s.disposables.filter(disposable).map((listener): CleanupStep => ({phase:'subscription',retry:true,run:() => listener.dispose()})),
      {phase:'pty',retry:true,run:() => pty.kill()},
      {phase:'output',retry:false,run:() => pending},
      {phase:'parser',retry:true,run:() => terminal.dispose()},
    ]};
    s.disposables.length = 0;
    pendingCleanup.set(s.id, entry);
    await cleanupOwned(entry);
    s.history = []; s.frame = null; s.binding = null;
    const event = Event.parse({type:'removed',sessionId:s.id,generation:s.generation,reason});
    for (const listener of listeners) {
      try { listener(event); }
      catch (error) { reportFailure(entry, 'notification', error); }
    }
  };
  async function execute(clientId: string, raw: unknown, principal: string, epoch: number, binding?: BindingInput, restore?: RestoreRequest): Promise<ResponseValue> {
    const parsed = Command.safeParse(raw);
    if (!parsed.success) return fail("INVALID_REQUEST", "Invalid terminal command");
    const c = parsed.data;
    if (c.appId !== appId) return fail("STALE_APP", "App restarted. Refresh the session list.");
    if (updating) return fail("UPDATE_PENDING", "Runtime update is pending");
    if (closing) return fail("CLOSING", "Application is quitting");
    const requestId = 'requestId' in c ? c.requestId : undefined;
    const key = requestId && !binding ? JSON.stringify([principal, requestId]) : null,
      hash = JSON.stringify(c);
    const receipt = key ? receipts.get(key) : undefined;
    if (receipt) {
      const r = receipt;
      return r.hash === hash
        ? r.result
        : fail("REQUEST_CONFLICT", "Request ID has different content");
    }
    if (key && receipts.size >= 4096)
      return fail("LIMIT", "Lifecycle request limit reached; restart after stopping sessions");
    const operate = async (): Promise<ResponseValue> => {
      if (c.op === "list")
        return { ok: true, value: { appId, sessions: [...sessions.values()].map(view) } };
      if (c.op === "create") {
        if (sessions.size + pendingCleanup.size >= maxSessions) return fail("LIMIT", "Session limit reached");
        if (restore && (sessions.has(restore.sessionId) || pendingCleanup.has(restore.sessionId))) return fail("CONFLICT", "Session already exists");
        let directory;
        try {
          directory = realpathSync(c.cwd || cwd);
          if (!statSync(directory).isDirectory()) throw Error();
        } catch {
          return fail("DIRECTORY", "Choose an existing directory");
        }
        const terminal = new Terminal({
          cols: 100,
          rows: 28,
          scrollback: 2000,
          allowProposedApi: true,
        });
        const serializer = new SerializeAddon();
        terminal.loadAddon(serializer);
        const id = restore?.sessionId ?? randomUUID(), generation = randomUUID(), createdAt = now();
        // A reply resumes its own conversation; a new Claude reply picks the id it can be resumed with later.
        const replying = !!c.codexPrompt || !!restore;
        const llm: Llm | null = replying ? c.replyLlm || 'codex' : null;
        const conversation: Conversation | undefined = restore?.conversation ?? (replying && llm === 'claude' ? { id: randomUUID(), resume: false } : undefined);
        const replyRoles = c.replyRoles||defaultPreferences().roles.filter(r=>r.selected);
        const disposables: (Disposable | void)[] = [];
        let replyCredential: ReplyCredential | undefined, sessionBinding: SessionBinding | null = null, pty: Pty;
        try {
          if (binding) {
            sessionBinding = Object.freeze({sessionId:id,...binding});
            replyCredential = prepareReply?.({...sessionBinding,principal});
            if (replyCredential?.dispose) disposables.push(replyCredential);
          }
          const outbox = replyCredential?.outbox;
          const prompt = outbox ? (c.codexPrompt ?? '').replaceAll(OUTBOX_SHELL_PLACEHOLDER, () => outboxShellLines(outbox.dir)).replaceAll(OUTBOX_PLACEHOLDER, () => outbox.dir) : c.codexPrompt ?? '';
          const launch: SpawnPty = replying && spawnReply ? (_file, _args, options) => spawnReply(prompt, options) : replying && c.replyLlm==="claude" ? (_file,_args,options)=>spawnClaudeProcess(prompt,options,spawn) : spawn;
          pty = launch(replying ? codex : shell, replying ? ["--no-alt-screen", "--no-daemon", "--sandbox", "danger-full-access", "--ask-for-approval", "never", "-C", directory, prompt] : [], {
            ...(replyCredential?.mcp ? {mcp:replyCredential.mcp} : {}),
            ...(outbox ? {outbox} : {}),
            ...(conversation ? {conversation} : {}),
            llm:c.replyLlm||"codex",
            name: "xterm-256color",
            cols: 100,
            rows: 28,
            cwd: directory,
            env: {
              ...Object.fromEntries(
                ["HOME", "USER", "LOGNAME", "SHELL", "PATH", "LANG", "LC_ALL", "TMPDIR"]
                  .flatMap((k) => { const value = process.env[k]; return value === undefined ? [] : [[k, value] as const]; }),
              ),
              TERM: "xterm-256color",
            },
          });
        } catch (error) {
          replyCredential?.dispose();
          terminal.dispose();
          const code = errorCode(error);
          return code==='CLAUDE_UNAVAILABLE'?fail(code,errorMessage(error) ?? ''):code==='CODEX_MCP_ISOLATION_UNSUPPORTED'
            ? fail(code,'Installed Codex cannot isolate reply MCP configuration. Run noscratch doctor.')
            : fail("SPAWN_FAILED", "Unable to start terminal. Check that the selected LLM CLI is installed and available on PATH.");
        }
        const s: LiveSession = {
          id,
          generation,
          title: c.title,
          cwd: directory,
          state: "running",
          exitCode: null,
          controller: null,
          cols: 100,
          rows: 28,
          sequence: 0,
          history: [],
          bytes: 0,
          terminal,
          serializer,
          pending: Promise.resolve(),
          frame: createOutputFramer(),
          queuedBytes: 0,
          removed: false, disposables,
          activity: createActivity(createdAt, !replying),
          binding: sessionBinding,replyRoles,
          replyPrincipal: binding ? principal : null,
          llm, lastOutputAt: createdAt,
          pty,
        };
        {
          if (binding) s.binding = Object.freeze({ sessionId: s.id, ...binding });
          sessions.set(s.id, s);
          if (s.pty.onConversation) s.disposables.push(s.pty.onConversation(() => onReplyChange()));
          if (s.pty.onActivity) {
            s.activity.tracked = true;
            s.disposables.push(s.pty.onActivity(event => {
              const atMs = now();
              void serialize(() => activity(s.id, event.type, atMs));
            }));
          }
          // One authoritative parser answers protocol queries, even with no view.
          const reply = (data: string) => {
            if (!s.removed && s.state === "running" && !closing) s.pty.write(data);
          };
          s.disposables.push(terminal.onData(reply));
          s.disposables.push(installColorQueries(terminal, reply));
          s.disposables.push(s.pty.onData((chunk) => {
            if (s.removed || closing) return;
            s.lastOutputAt = now();
            let data: string;
            try {
              if (!s.frame) throw TypeError("Output framer released");
              data = s.frame(chunk);
            } catch {
              s.pty.kill();
              return;
            }
            if (!data) return;
            s.queuedBytes += Buffer.byteLength(data);
            if (s.queuedBytes > 256 * 1024) s.pty.pause?.();
            s.pending = s.pending.then(
              () => {
                if (s.removed || closing) return;
                return new Promise<void>((resolve) =>
                  terminal.write(data, () => {
                    if (s.removed || closing) { resolve(); return; }
                    s.sequence++;
                    s.history.push({ sequence: s.sequence, data });
                    s.bytes += Buffer.byteLength(data);
                    while (s.bytes > replayLimit && s.history.length) {
                      const dropped = s.history.shift();
                      if (dropped) s.bytes -= Buffer.byteLength(dropped.data);
                    }
                    emit({
                      type: "output",
                      sessionId: s.id,
                      generation: s.generation,
                      sequence: s.sequence,
                      data,
                    });
                    s.queuedBytes -= Buffer.byteLength(data);
                    if (s.queuedBytes < 64 * 1024) s.pty.resume?.();
                    resolve();
                  }),
                );
              },
            );
          }));
          s.disposables.push(s.pty.onExit(({ exitCode }) => {
            replyCredential?.dispose();
            const atMs = now();
            void serialize(() => {
              if (s.removed || closing) return;
              s.state = "exited";
              s.exitCode = exitCode;
              s.controller = null;
              s.activity = createActivity(atMs);
              changed(s);
            });
          }));
          changed(s);
          return { ok: true, value: view(s) };
        }
      } else {
        // Management-only commands (pending sends) carry no generation and never reach here.
        const s = 'generation' in c ? sessions.get(c.sessionId) : undefined;
        if (!s || !('generation' in c)) return fail("NOT_FOUND", "Session not found");
        if (s.generation !== c.generation)
          return fail("STALE_SESSION", "Session generation changed");
        if (c.op === "attach") {
          await s.pending;
          const first = s.history[0]?.sequence ?? s.sequence + 1;
          const since = c.since;
          const replay = since !== undefined && since >= first - 1 && since <= s.sequence;
          return {
            ok: true,
            value: {
              mode: replay ? "replay" : "snapshot",
              session: view(s),
              sequence: s.sequence,
              ansi: replay
                ? s.history
                    .filter((e) => since !== undefined && e.sequence > since)
                    .map((e) => e.data)
                    .join("")
                : s.serializer.serialize(),
            },
          };
        }
        if (c.op === "release" || c.op === "detach") {
          if (s.controller === clientId) {
            s.controller = null;
            changed(s);
          }
          return { ok: true, value: null };
        }
        if (c.op === 'interaction') {
          activity(s.id, 'interaction', now());
          return { ok: true, value: null };
        }
        if (c.op === 'stop') {
          const result: ResponseValue = { ok: true, value: view(s) };
          await remove(s, 'stopped');
          return result;
        }
        if (s.state !== "running") return fail("EXITED", "Session has exited");
        if (c.op === "control") {
          s.controller = clientId;
          changed(s);
          return { ok: true, value: view(s) };
        }
        if (c.op === "input") {
          if (s.pty.ready === false) return fail("STARTING", "Codexを起動しています。入力はまだ送信されていません。");
          // Receiving input is the user's intent to operate. Claim and write in
          // the same queue entry so the first character cannot race a takeover.
          if (s.controller !== clientId) {
            s.controller = clientId;
            changed(s);
          }
          activity(s.id, "input", now());
          s.pty.write(c.data);
          return { ok: true, value: null };
        }
        if (c.op === "resize") {
          if (s.controller !== clientId)
            return fail("NOT_CONTROLLER", "Only the current input client can resize");
          await s.pending;
          if (epoch !== (epochs.get(clientId) || 0) || s.controller !== clientId)
            return fail("DISCONNECTED", "Connection lost control");
          s.pty.resize(c.cols, c.rows);
          s.terminal.resize(c.cols, c.rows);
          s.cols = c.cols;
          s.rows = c.rows;
          s.sequence++;
          s.history = [];
          s.bytes = 0;
          emit({ type: "reset", sessionId: s.id, generation: s.generation });
          changed(s);
          return { ok: true, value: null };
        }
      }
      return fail("INVALID_REQUEST", "Invalid terminal command");
    };
    const result = await operate();
    if (key) receipts.set(key, { hash, result });
    return result;
  }
  return {
    appId,
    defaultCwd: cwd,
    ownsReply(sessionId: string, principal: string): boolean {
      const s = sessions.get(sessionId);
      return s !== undefined && s.replyPrincipal !== null && s.replyPrincipal === principal;
    },
    // Reservations cover asynchronous capture/folder preparation outside the
    // session queue. Their synchronous acquisition shares the admission fence.
    beginUpdateWork() {
      if (closing || updating) throw Object.assign(Error('Runtime update is pending'), {code:'UPDATE_PENDING'});
      preparing++;
      let released = false;
      return () => { if (!released) { released = true; preparing--; } };
    },
    prepareUpdate(): Promise<UpdateAdmission> {
      return serialize((): UpdateAdmission => {
        if (closing) return {status:'busy',code:'BUSY'};
        if (pendingCleanup.size || preparing || !canUpdate()) return {status:'busy',code:'BUSY'};
        // Replies are saved and resume after the update, so only one that is writing (or cannot resume) holds it.
        // Codex reports its turns; Claude does not, so it counts as writing until its screen is quiet.
        const atMs = now();
        const holds = (s: LiveSession): boolean => s.state === 'running' && (!s.binding || !s.llm || !s.pty.conversationId ||
          s.activity.turns > 0 || s.activity.tools > 0 || (!s.activity.tracked && atMs - s.lastOutputAt < QUIET_MS));
        if ([...sessions.values()].some(holds)) return {status:'busy',code:'BUSY'};
        updating = true;
        return {status:'ready'};
      });
    },
    recordActivity(sessionId: string, type: Activity, atMs: number = now()): Promise<void> { return serialize(() => activity(sessionId, type, atMs)); },
    reapIdle(atMs: number = now()): Promise<string[]> {
      return serialize(async () => {
        const removed: string[] = [];
        for (const entry of pendingCleanup.values()) await cleanupOwned(entry);
        for (const s of sessions.values()) {
          const status = idleState(s.activity, atMs);
          if (status === 'unknown') {
            diagnosticRecords.set(s.id, {sessionId:s.id,code:'BUSY_UNKNOWN'});
            trimOldest(diagnosticRecords, 128);
          }
          if (status === 'idle') { await remove(s, 'idle'); removed.push(s.id); }
        }
        return removed;
      });
    },
    diagnostics(): RuntimeDiagnostic[] { return [...diagnosticRecords.values()].map(diagnostic => diagnostic.code === 'TEARDOWN_FAILED' ? {...diagnostic,pending:pendingCleanup.has(diagnostic.sessionId)} : diagnostic); },
    // Running replies that can start again in the same conversation (see RestorableReply).
    restorable(): RestorableReply[] {
      return [...sessions.values()].flatMap((s): RestorableReply[] => {
        const conversationId = s.pty.conversationId, binding = s.binding;
        if (s.state !== 'running' || !binding || binding.tabId === undefined || !s.replyPrincipal || !s.llm || !conversationId) return [];
        return [{ sessionId: s.id, title: s.title, cwd: s.cwd, llm: s.llm, roles: s.replyRoles, conversationId, target: binding.target, tabId: binding.tabId, principal: s.replyPrincipal, ...(binding.knowledge ? { knowledge: { ...binding.knowledge } } : {}) }];
      });
    },
    replyBinding(sessionId: string): SessionBinding | null { return sessions.get(sessionId)?.binding || null; },
    // The tab the reply is bound to now (rebinding moves it) and the browser profile that owns it.
    replyTab(sessionId: string): { tabId: number; connectionId: string } | null {
      const binding = sessions.get(sessionId)?.binding;
      return binding?.tabId === undefined ? null : { tabId: binding.tabId, connectionId: binding.target.connectionId };
    },
    replySessionFor({ sessionId, generation, principal, connectionId, tabId }: { sessionId: string; generation: string; principal: string; connectionId: string; tabId: number }): { session: Session; target: Readonly<BoundTargetValue> } | null {
      const s = sessions.get(sessionId);
      if (!s || s.generation !== generation || s.state !== 'running' || s.pty.failed ||
          s.replyPrincipal !== principal || s.binding?.target.connectionId !== connectionId ||
          !Number.isSafeInteger(tabId) || s.binding?.tabId !== tabId || !s.binding) return null;
      return { session: view(s), target: s.binding.target };
    },
    // The caller has re-verified the bound target in toTabId; only the tab route changes.
    rebindReplyTab({ sessionId, generation, principal, connectionId, fromTabId, toTabId }: { sessionId: string; generation: string; principal: string; connectionId: string; fromTabId: number; toTabId: number }): Session | null {
      const s = sessions.get(sessionId);
      if (!s?.binding || s.generation !== generation || s.state !== 'running' || s.pty.failed || s.replyPrincipal !== principal ||
          s.binding.target.connectionId !== connectionId || s.binding.tabId !== fromTabId || !Number.isSafeInteger(toTabId) || toTabId <= 0) return null;
      s.binding = Object.freeze({ ...s.binding, tabId: toTabId });
      onReplyChange();
      return view(s);
    },
    createReplySession(clientId: string, command: CommandValue, binding: BindingInput, principal: string = clientId, restore?: RestoreRequest): Promise<ResponseValue> {
      const target = Object.freeze(BoundTarget.parse(binding.target));
      if (typeof binding.credentialRef !== 'string' || !binding.credentialRef) throw Error('Invalid binding credential');
      const epoch = epochs.get(clientId) || 0;
      return serialize((): ResponseValue | Promise<ResponseValue> => {
        if (epoch !== (epochs.get(clientId) || 0)) return fail('DISCONNECTED', 'Connection is no longer active');
        const parsed = Command.safeParse(command);
        if (!parsed.success || parsed.data.op !== 'create') return fail('INVALID_REQUEST', 'Invalid command');
        if (!restore && parsed.data.appId === appId && binding.tabId !== undefined && Number.isSafeInteger(binding.tabId) && binding.tabId > 0) {
          const existing = [...sessions.values()].find(s => s.state === 'running' && !s.pty.failed &&
            s.replyPrincipal === principal && s.binding?.tabId === binding.tabId && equalTarget(s.binding?.target, target) &&
            !!s.binding?.knowledge === !!binding.knowledge);
          if (existing) return {ok:true,value:view(existing)};
        }
        const knowledge = binding.knowledge ? Object.freeze({ ...binding.knowledge }) : undefined;
        return execute(clientId, command, principal, epoch, {target, credentialRef: binding.credentialRef, tabId: binding.tabId, ...(knowledge ? { knowledge } : {})}, restore);
      });
    },
    replyFailed(sessionId: string): boolean { return sessions.get(sessionId)?.pty.failed === true; },
    async enqueueReply(sessionId: string, prompt: string): Promise<Session> {
      const s = sessions.get(sessionId);
      const enqueue = s?.pty.enqueue;
      if (!s || s.state !== "running" || !enqueue) throw Error("Codex session is unavailable");
      await enqueue.call(s.pty, prompt);
      return view(s);
    },
    request(clientId: string, command: unknown, principal: string = clientId): Promise<ResponseValue> {
      const epoch = epochs.get(clientId) || 0;
      const task = queue
        .then(() =>
          epoch === (epochs.get(clientId) || 0)
            ? execute(clientId, command, principal, epoch)
            : fail("DISCONNECTED", "Connection is no longer active"),
        )
        .then((r): ResponseValue => Response.parse(r))
        .catch(() => fail("IO_ERROR", "Terminal operation failed"));
      queue = task.then(() => {});
      return task;
    },
    subscribe(fn: (event: TerminalEvent) => void): () => void {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    disconnect(clientId: string): void {
      epochs.set(clientId, (epochs.get(clientId) || 0) + 1);
      for (const s of sessions.values())
        if (s.controller === clientId) {
          s.controller = null;
          changed(s);
        }
    },
    async shutdown(): Promise<void> {
      closing = true;
      await queue;
      for (const s of sessions.values()) await remove(s, 'stopped');
      for (const entry of pendingCleanup.values()) await cleanupOwned(entry);
      listeners.clear();
    },
    list(): Session[] {
      return [...sessions.values()].map(view);
    },
  };
}
export type SessionManager = ReturnType<typeof createSessionManager>;
