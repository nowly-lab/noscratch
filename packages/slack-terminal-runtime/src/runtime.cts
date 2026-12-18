import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { createSessionManager, type SessionManager } from './sessions.cjs';
import { createReplyManager, type CaptureRequest, type ReplyManager, type ResolvedCapture } from './replies.cjs';
import { createTerminalServer, type ServerManagement, type TerminalServer } from './server.cjs';
import { SWEEP_MS } from './activity.cjs';
import { createReplyBindings, type ReplyBindings } from './reply-bindings.cjs';
import { createReplyDirectory } from './reply-directory.cjs';
import { createReplyControl, type ReplyControl } from './reply-control.cjs';
import { createPendingSends } from './pending-sends.cjs';
import { createReplySessionStore, restoreReplies, savedReplies } from './reply-sessions.cjs';
import { createAttachments } from './attachments.cjs';
import { randomUUID } from 'node:crypto';
import type { DispatchCall, DispatchResult } from './provider-dispatch.cjs';
import { createOperationLedger } from './operation-ledger.cjs';
import { createReplyCapture } from './reply-capture.cjs';
import { createExtensionBridge } from './extension-bridge.cjs';
import { createBoundProvider } from './bound-provider.cjs';
import { spawnCodexProcess } from './codex-process.cjs';
import {spawnClaudeProcess} from './claude-process.cjs';
import { loadPtySpawn } from './owned-children.cjs';
import { connectable, type ProviderSupervisor } from './provider-client.cjs';
import type { ServiceDescriptor } from './descriptor.cjs';
import type { McpGateway } from './mcp-gateway.mjs';
import { createKnowledgeStore, knowledgeFailure } from './knowledge.cjs';
import { KnowledgeDraft, KnowledgeWorkspaceId } from './knowledge-contracts.cjs';
import type { KnowledgeSaveResult } from './pending-sends.cjs';
import type { ToolMode } from './tool-mode.cjs';
import { createOutbox, snapshotKnowledge, type Outbox, sweepOutboxes } from './outbox.cjs';
import { offerLlmCall, sendToolFor } from './llm-offer.cjs';
import { KNOWLEDGE_SAVE_TOOL, KnowledgeScope } from './knowledge-contracts.cjs';
import type { Llm, LlmReadiness, RuntimeDiagnostic, SpawnPty, SpawnReply } from './types.cjs';
export type { Pty, PtyOptions, RuntimeDiagnostic } from './types.cjs';
export type { ProviderSupervisor } from './provider-client.cjs';
export type { ReplyBindings } from './reply-bindings.cjs';
export type { SessionManager } from './sessions.cjs';
export type { ReplyManager } from './replies.cjs';
export type { ServerStatus } from './server.cjs';
export type Descriptor = ServiceDescriptor;
export type RuntimeOptions = {
  profile: string;
  staticRoot: string;
  defaultCwd: string;
  checkLlm?: (llm: Llm) => Promise<LlmReadiness>;
  spawnPty?: SpawnPty;
  spawnReply?: SpawnReply;
  now?: () => number;
  onDiagnostic?: (diagnostic: RuntimeDiagnostic) => void;
  resolveCapture?: (request: CaptureRequest) => Promise<ResolvedCapture>;
  providerFactory?: () => ProviderSupervisor | null | Promise<ProviderSupervisor | null>;
  chooseDirectory?: (name: string, previous: string) => Promise<string | null>;
  /** Last-resort root for reply folders; defaults to <os.tmpdir()>/noscratch-workspaces. */
  temporaryDirectory?: string;
  shell?: string;
  management?: ServerManagement;
  /** 'files': the reply and knowledge LLMs get no MCP server; they write to an outbox (tool-mode.cts). */
  toolMode?: ToolMode;
};
export type Runtime = {
  readonly providers: ProviderSupervisor | null | undefined;
  replyBindings: ReplyBindings;
  instanceId: string;
  manager: ReplyManager;
  replyControl: ReplyControl;
  server: TerminalServer;
  resumeSaved(): Promise<number>;
  start(): Promise<Descriptor>;
  stop(): Promise<void>;
};
const ExtensionConnection = z.looseObject({ publicKey: z.string() });
type SweepDiagnostic = Extract<RuntimeDiagnostic, { code: 'IDLE_SWEEP_FAILED' }>;

export async function createRuntime({
  profile,
  staticRoot,
  defaultCwd,
  spawnPty,
  spawnReply,
  checkLlm,
  resolveCapture,
  management,
  providerFactory,
  now = Date.now,
  onDiagnostic = (diagnostic) => console.error('[noscratch-runtime]', diagnostic),
  chooseDirectory,
  temporaryDirectory,
  shell = process.env.SHELL || '/bin/zsh',
  toolMode = 'mcp',
}: RuntimeOptions): Promise<Runtime> {
  for (const [name, value] of Object.entries({ profile, staticRoot, defaultCwd, shell })) {
    if (typeof value !== 'string' || !path.isAbsolute(value)) throw Error(`${name} must be an absolute path`);
  }
  let gateway: McpGateway | null | undefined, mcpEndpoint: string | null | undefined, descriptor: Descriptor | undefined;
  const replyBindings = createReplyBindings({lookup:id=>base.replyBinding(id),now});
  const base: SessionManager = createSessionManager({
    spawn: spawnPty || loadPtySpawn(),
    spawnReply: spawnReply || ((prompt, options) => options.llm==='claude'?spawnClaudeProcess(prompt, options, spawnPty):spawnCodexProcess(prompt, options, spawnPty)),
    prepareReply(binding) {
      if (toolMode === 'files') return openOutbox(binding);
      if (!gateway || !mcpEndpoint) throw Error('CAPTURE_UNAVAILABLE');
      const credential=replyBindings.claim(binding);
      return {mcp:{endpoint:mcpEndpoint,token:credential.token},dispose:credential.dispose};
    },
    shell,
    cwd: defaultCwd,
    now,
    onDiagnostic,
    // Updates wait while restoring and after a failed save, so a restart never loses or resurrects a reply.
    canUpdate: () => !gateway || (saving && saved),
    onReplyChange: () => save(),
  });
  const directory = createReplyDirectory();
  // A waiting send ends with its conversation; an exited session keeps its reply row.
  base.subscribe(event => {
    if (event.type === 'session' && event.session.state === 'exited') pending.discard(event.session.id);
    if (event.type !== 'removed') return;
    directory.remove(event.sessionId);
    pending.discard(event.sessionId);
  });
  // One knowledge store: the extension saves through the manager, the reply LLM reads through the gateway.
  const knowledge = createKnowledgeStore({ folder: profile });
  const manager = createReplyManager({
    manager: base,
    toolMode,
    directory,
    knowledge,
    userData: profile,
    checkLlm,
    defaultDirectory: defaultCwd,
    ...(temporaryDirectory ? { temporaryDirectory } : {}),
    chooseDirectory: chooseDirectory || (async () => null),
    resolveCapture: resolveCapture || (input => captures.resolve(input)),
    now,
  });
  const captures = createReplyCapture({bindings:replyBindings,now,probe:input=>{
    if(!connectable(providers))throw Object.assign(Error('Browser not ready'),{code:'NOT_READY'});
    return createBoundProvider({supervisor:providers}).probe(input);
  }});
  const extensionBridge = createExtensionBridge({profile,getProviders:()=>providers,getDescriptor:()=>descriptor,issueDevice:id=>server.issueExtensionDevice(id),captures,getManager:()=>manager});
  // A confirmed send runs against the session's current tab, which may have been rebound.
  const confirmSend = async (call: DispatchCall): Promise<DispatchResult> => {
    const live = base.replyBinding(call.binding.sessionId), current = gateway;
    if (!live || live.tabId === undefined) return {ok:false,code:'NOT_FOUND'};
    if (!current) return {ok:false,code:'NOT_READY'};
    let release: () => void;
    try { release = manager.beginUpdateWork(); } catch { return {ok:false,code:'UPDATE_PENDING'}; }
    try { return await current.dispatch({...call,binding:{sessionId:live.sessionId,target:live.target,tabId:live.tabId}}); }
    finally { release(); }
  };
  // A confirmed knowledge entry is saved for the reply's verified target and the page its bookmark was on.
  const saveKnowledge = async (sessionId: string, text: string): Promise<KnowledgeSaveResult> => {
    const live = base.replyBinding(sessionId);
    if (!live?.knowledge) return {ok:false,code:'NOT_FOUND'};
    const workspaceId = KnowledgeWorkspaceId.safeParse(live.target.workspaceId);
    const draft = KnowledgeDraft.safeParse({provider:live.target.provider,workspaceId:workspaceId.success?workspaceId.data:null,text,...live.knowledge});
    if (!draft.success) return {ok:false,code:'INVALID_REQUEST'};
    try { const {created} = await knowledge.save(draft.data); for (const entry of outboxes.values()) refreshKnowledge(entry); return {ok:true,created}; }
    catch (error) { return {ok:false,code:knowledgeFailure(error).code}; }
  };
  const attachments = createAttachments({ newId: randomUUID });
  const pending = createPendingSends({ dispatch: confirmSend, emit: event => manager.publish(event), now, newId: randomUUID, attachments, beginWork: () => manager.beginUpdateWork(), saveKnowledge });
  // No-MCP mode: the LLM's outbox stands in for its MCP tools. The binding is claimed the same way
  // and resolved again for every file, so a revoked or ended reply hands nothing on.
  const outboxes = new Map<string, { outbox: Outbox; scope: KnowledgeScope | null }>();
  const knowledgeScope = (target: { provider: string; workspaceId: string }): KnowledgeScope | null => {
    const scope = KnowledgeScope.safeParse({ provider: target.provider, workspaceId: target.workspaceId });
    return scope.success ? scope.data : null;
  };
  const refreshKnowledge = (entry: { outbox: Outbox; scope: KnowledgeScope | null }) => {
    if (!entry.scope) return;
    try { snapshotKnowledge(entry.outbox.files.knowledgeDir, knowledge, entry.scope); }
    catch (error) { console.error('[noscratch-runtime] knowledge copy', error instanceof Error ? error.message : String(error)); }
  };
  function openOutbox(binding: Parameters<NonNullable<Parameters<typeof createSessionManager>[0]['prepareReply']>>[0]) {
    const credential = replyBindings.claim(binding);
    const sessionId = binding.sessionId;
    let outbox: Outbox;
    try {
      outbox = createOutbox({ profile, sessionId, async onFile(body) {
        const live = replyBindings.resolve(credential.token);
        if (!live) return { ok: false, code: 'CAPABILITY_UNAVAILABLE' };
        const saving = body.kind === 'knowledge';
        return offerLlmCall({
          binding: live, operationId: randomUUID(),
          toolName: saving ? KNOWLEDGE_SAVE_TOOL : sendToolFor(live.target.provider),
          args: saving ? { text: body.text } : { text: body.text, ...(body.attachments.length ? { attachments: body.attachments } : {}) },
          writing: !!base.replyBinding(sessionId)?.knowledge, kind: saving ? null : 'mutation',
          pending, attachments, replyFolder: manager.list().find(session => session.id === sessionId)?.cwd ?? null,
        });
      } });
    } catch (error) { credential.dispose(); throw error; }
    const entry = { outbox, scope: knowledgeScope(binding.target) };
    outboxes.set(sessionId, entry);
    refreshKnowledge(entry);
    return { outbox: outbox.files, dispose() { if (outboxes.get(sessionId) === entry) outboxes.delete(sessionId); outbox.dispose(); credential.dispose(); } };
  }
  const replyControl = createReplyControl({ manager, directory, pending, focusTab: tab => {
    if (!connectable(providers)) throw Object.assign(Error('Browser not ready'), {code:'NOT_READY'});
    return createBoundProvider({supervisor:providers}).focusTab(tab);
  } });
  // Running replies are saved as they change and resumed by the next service. Saving starts only
  // after the saved ones were resumed, and stops before shutdown so stopping never forgets them.
  const store = createReplySessionStore({ profile });
  let saving = false, saved = true, resumeStarted = false, restoring: Promise<number> = Promise.resolve(0);
  const save = () => {
    if (!saving) return;
    saved = store.save(savedReplies({ restorable: base.restorable(), metas: directory.list(), pending: id => pending.saved(id), toolMode }));
  };
  manager.subscribe(event => { if (event.type !== 'output' && event.type !== 'reset') save(); });
  const server = createTerminalServer({ manager, userData: profile, staticRoot, now, management, extensionBridge, replyControl, handleMcp:(req,res)=>{if(gateway)return gateway.handleHttp(req,res);res.writeHead(503);res.end();} });
  let sweep: ReturnType<typeof setInterval> | null | undefined,
    providers: ProviderSupervisor | null | undefined,
    startPromise: Promise<Descriptor> | null | undefined,
    stopping = false,
    stopPromise: Promise<void> | null | undefined;
  return {
    instanceId: manager.appId,
    manager,
    replyControl,
    server,
    replyBindings,
    // Called by the service once it is published and has answered its identity check: saved replies
    // start again then (each LLM launch takes time), and the file is kept until they all did.
    // Resolves with how many came back.
    resumeSaved() {
      if (!gateway || stopping || resumeStarted) return restoring;
      resumeStarted = true;
      restoring = restoreReplies({ saved: store.load(), manager, bindings: replyBindings, pending, directory, now, active: () => !stopping, toolMode }).then(count => {
        if (!stopping) { saving = true; save(); }
        // Folders of replies that did not come back (or of the other mode) hold copies and drafts.
        try { sweepOutboxes(profile, new Set(outboxes.keys())); }
        catch (error) { console.error('[noscratch-runtime] outbox sweep', error instanceof Error ? error.message : String(error)); }
        return count;
      });
      return restoring;
    },
    get providers() {
      return providers;
    },
    start() {
      if (startPromise) return startPromise;
      stopping = false;
      stopPromise = null;
      const started = (async (): Promise<Descriptor> => {
        providers = providerFactory ? await providerFactory() : null;
        if (stopping) throw Error('STOPPED');
        await providers?.start();
        if (stopping) throw Error('STOPPED');
        if (connectable(providers)) {
          const {createMcpGateway}=await import('./mcp-gateway.mjs');
          gateway=await createMcpGateway({supervisor:providers,bindings:replyBindings,pending,attachments,replyFolder:sessionId=>manager.list().find(session=>session.id===sessionId)?.cwd??null,ledger:createOperationLedger({profile}),beginUpdateWork:()=>manager.beginUpdateWork(),knowledge,knowledgeSession:sessionId=>!!base.replyBinding(sessionId)?.knowledge,activity:(id,type)=>{void manager.recordActivity(id,type,now());}});
        }
        if (stopping) throw Error('STOPPED');
        const status = await server.start();
        const endpoint = status.endpoint;
        if (!endpoint) throw Error('Browser listener unavailable');
        mcpEndpoint=gateway?endpoint.replace('ws:','http:').replace('/terminal','/mcp'):null;
        if (stopping) throw Error('STOPPED');
        if (!sweep) {
          const timer = setInterval(() => {
            void Promise.resolve()
              .then(() => manager.reapIdle(now()))
              // A Codex thread id and a rebound tab are learned without an event.
              .then(() => save())
              .catch((error: unknown) => {
                const diagnostic: SweepDiagnostic = {
                  code: 'IDLE_SWEEP_FAILED',
                  message: error instanceof Error ? error.message : String(error),
                };
                try {
                  onDiagnostic(diagnostic);
                } catch {
                  console.error('[noscratch-runtime]', diagnostic);
                }
              });
          }, SWEEP_MS);
          timer.unref();
          sweep = timer;
        }
        const { publicKey } = ExtensionConnection.parse(JSON.parse(fs.readFileSync(path.join(profile, 'extension-connection.json'), 'utf8')));
        const published: Descriptor = {
          protocolVersion: 2,
          minProtocolVersion: 2,
          maxProtocolVersion: 2,
          instanceId: manager.appId,
          endpoint,
          mcpEndpoint,
          publicKey,
          pid: process.pid,
          capabilities: gateway?['terminal','mcp','service-update-admission']:['terminal','service-update-admission'],
        };
        descriptor = published;
        return published;
      })().catch(async (error: unknown) => {
        await gateway?.close();
        gateway=null;mcpEndpoint=null;
        await providers?.stop();
        startPromise = null;
        throw error;
      });
      startPromise = started;
      return started;
    },
    stop() {
      if (stopPromise) return stopPromise;
      stopping = true;
      // One last save (a Codex thread or a tab learned just now), then nothing ends up in the file.
      save();
      saving = false;
      const stopped = (async () => {
        // Replies still resuming are started before shutdown stops them; the file keeps them.
        await restoring;
        clearInterval(sweep ?? undefined);
        sweep = null;
        try {
          try {
            await gateway?.close();
            gateway=null;mcpEndpoint=null;
            await providers?.stop();
          } finally {
            await startPromise?.catch(() => {});
            clearInterval(sweep ?? undefined);
            sweep = null;
            await server.stop();
          }
        } finally {
          await manager.shutdown();
          startPromise = null;
        }
      })();
      stopPromise = stopped;
      return stopped;
    },
  };
}
