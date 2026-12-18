import { spawn, execFile, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import WebSocket from 'ws';
import {createCodexMcpConfig,createCodexMcpConfigAsync,assertCodexMcpIsolation,createCodexNoMcpConfig,createCodexNoMcpConfigAsync,assertCodexNoMcp} from './codex-config.cjs';
import { loadPtySpawn } from './owned-children.cjs';
import { errorMessage } from './errors.cjs';
import type { Activity, Disposable, Pty, PtyExit, PtyOptions, SpawnPty } from './types.cjs';
// App-server frames are untrusted JSON; fields are read structurally and checked at use.
const prop = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
type Pending = { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout };
type Resource = { name: string; present: boolean; release(): void };
export type CodexProcess = Pty & {
  closed: Promise<void>;
  readonly conversationId: string | undefined;
  readonly failed: boolean;
  readonly ready: boolean;
  enqueue(text: string): Promise<void>;
  pause(): void;
  resume(): void;
  onActivity(fn: (event: { type: Activity }) => void): Disposable;
  onData(fn: (data: string) => void): Disposable;
  onExit(fn: (event: PtyExit) => void): Disposable;
};
// Native Codex TUI owns rendering and input. Queue requests use its private server,
// never keyboard injection, so an unfinished user instruction stays untouched.
export function spawnCodexProcess(prompt: string, options: PtyOptions, spawnPty: SpawnPty = loadPtySpawn()): CodexProcess {
  const executable=options.codexPath || 'codex';
  const directory = fs.mkdtempSync('/tmp/slack-codex-'); fs.chmodSync(directory, 0o700);
  const socketPath = path.join(directory, 's'), endpoint = 'unix://' + socketPath;
  // A resumed reply already knows its thread; a new one learns it from thread/started.
  const resuming = options.conversation?.resume === true ? options.conversation.id : undefined;
  // `codex resume --remote` refuses permission flags, so a resumed reply's app server carries the same policy.
  const policy = resuming ? ['-c','sandbox_mode="danger-full-access"','-c','approval_policy="never"'] : [];
  type Started = { args: string[]; env: PtyOptions['env']; backend: ChildProcess };
  let started: Started | undefined;
  const dataListeners = new Set<(data: string) => void>(), exitListeners = new Set<(event: PtyExit) => void>(), activityListeners = new Set<(event: { type: Activity }) => void>(), requests = new Map<number, Pending>(), activeTurns = new Set<unknown>(), activeTools = new Set<unknown>();
  let pty: Pty | undefined, socket: WebSocket | undefined, thread: string | undefined = resuming, failed = false, stopped = false, seq = 0, size = {cols:options.cols,rows:options.rows};
  let exitResult: PtyExit | undefined, cleaning = false, backendExited = false, ptyExited = false, socketClosed = false;
  let forceBackend: NodeJS.Timeout | undefined,backendDone: () => void = () => {};
  const closed=new Promise<void>(resolve=>{backendDone=resolve;});
  const released = new Set<string>();
  // A new reply's prompt is its first turn; a resumed reply waits for the person.
  const queuedTurns = new Set<object>(resuming ? [] : [{}]);
  const conversationListeners = new Set<(id: string) => void>();
  const activity = (type: Activity) => activityListeners.forEach(fn => fn({type}));
  const beginQueued = () => { const token = {}; queuedTurns.add(token); activity('turn-start'); return token; };
  const cancelQueued = (token: object) => { if (queuedTurns.delete(token)) activity('turn-end'); };
  let identify: () => void = () => {};
  const identified = new Promise<void>(resolve => { identify = resolve; });
  const emit = (data: string) => dataListeners.forEach(fn=>fn(data));
  const cleanupError = (resource: string, error: unknown) => Error(resource + ': ' + (error instanceof Error ? error.message : String(error)), {cause:error});
  function releaseOwned(): Error[] {
    if (cleaning) return [];
    cleaning = true;
    const failures: Error[] = [];
    try {
      const resources: Resource[] = [
        {name:'socket',present:!!socket,release:() => { if (!socketClosed) socket?.close(); }},
        {name:'pty',present:!!pty,release:() => { if (!ptyExited) pty?.kill(); }},
        {name:'backend',present:true,release:() => {
          const backend = started?.backend;
          // A resumed reply stopped before its app server started has nothing to wait for.
          if (!backend) { backendExited = true; backendDone(); return; }
          if (!backendExited && !forceBackend) forceBackend=setTimeout(()=>{
            if (!backendExited) {
              try { if (backend.kill('SIGKILL') === false) backendDone(); }
              catch (error) { console.error('[noscratch-runtime] Cannot force owned Codex backend shutdown',errorMessage(error));backendDone(); }
            }
          },5000);
          if (!backendExited && backend.kill('SIGTERM') === false) throw Error('Backend did not accept the termination signal');
        }},
      ];
      for (const resource of resources) {
        if (!resource.present || released.has(resource.name)) continue;
        try { resource.release(); released.add(resource.name); }
        catch (error) { failures.push(cleanupError(resource.name, error)); }
      }
    } finally { cleaning = false; }
    return failures;
  }
  function finish(code: number): Error[] {
    const notify = !exitResult, exit = exitResult ?? {exitCode:code};
    if (notify) {
      stopped = true; exitResult = exit;
      for (const pending of requests.values()) { clearTimeout(pending.timer); pending.reject(Error('Codex stopped')); }
      requests.clear();
    }
    // Logical exit is one-shot; resource release is independently retryable.
    // A reentrant inner PTY exit must not release the same resource twice.
    const failures = releaseOwned();
    if (notify) {
      const observers = [...exitListeners];
      dataListeners.clear(); exitListeners.clear(); activityListeners.clear();
      queuedTurns.clear(); activeTurns.clear(); activeTools.clear();
      for (const observer of observers) {
        try { observer(exit); }
        catch (error) { failures.push(cleanupError('exit observer', error)); }
      }
    }
    return failures;
  }
  function finishFromEvent(code: number) {
    const failures = finish(code);
    if (failures.length) console.error('[noscratch-runtime] Codex cleanup incomplete', new AggregateError(failures));
  }
  const startBackend = (configured: { args: string[]; env: PtyOptions['env'] }): Started => {
    const env: PtyOptions['env'] = {...configured.env}; delete env.ELECTRON_RUN_AS_NODE;
    const backend = spawn(executable, [...configured.args,...policy,'app-server', '--listen', endpoint], {cwd:options.cwd, env, stdio:['ignore','ignore','ignore']});
    backend.on('error',()=>{if(!backend.pid){backendExited=true;clearTimeout(forceBackend);backendDone();}if(!stopped){failed=true;emit('\r\nCodexを起動できません。CLIのインストールを確認してください。\r\n');finishFromEvent(1);}});
    backend.on('exit',code=>{backendExited=true;clearTimeout(forceBackend);backendDone();if(!stopped){failed=true;emit('\r\nCodexの接続が終了しました。\r\n');finishFromEvent(code||1);}});
    started = { args: configured.args, env, backend };
    return started;
  };
  const configuration = { executable, cwd: options.cwd, env: options.env, mcp: options.mcp };
  // No-MCP mode (tool-mode.cts): no MCP server at all, hooks, apps and plugins off; the reply writes
  // its text to its outbox with its own shell instead.
  const noMcp = !!options.outbox && !options.mcp;
  const configure = () => noMcp ? createCodexNoMcpConfig(configuration) : createCodexMcpConfig(configuration);
  const configureAsync = () => noMcp ? createCodexNoMcpConfigAsync(configuration) : createCodexMcpConfigAsync(configuration);
  // A new reply checks its MCP isolation right away, so a refusal reaches the person as an error.
  // A resumed reply (many start at once after a restart) checks it without blocking the service.
  if (!resuming) startBackend(configure());
  const rpc = (method: string, params: object) => new Promise<unknown>((resolve,reject)=>{
    const id=++seq;
    const timer=setTimeout(()=>{requests.delete(id);reject(Error('Codex response timeout'));},20000);
    requests.set(id,{resolve,reject,timer});socket?.send(JSON.stringify({id,method,params}));
  });
  const ready = (async()=>{
    if (!started) {
      const configured = await configureAsync();
      // Stopped while the check ran: no app server may start for a reply that is gone.
      if (stopped) throw Error('Codex stopped');
      startBackend(configured);
    }
    if (!started) throw Error('Codex stopped');
    const { args: configuredArgs, env } = started;
    for(let i=0;!fs.existsSync(socketPath);i++){
      if(stopped || i>=100) throw Error('Codex startup timeout');
      await new Promise<void>(r=>setTimeout(r,100));
    }
    if(stopped) throw Error('Codex stopped');
    const ws = new WebSocket('ws+unix://' + socketPath + ':/');
    socket = ws;
    ws.on('message',raw=>{
      if (stopped) return;
      try {
        const value: unknown=JSON.parse(raw.toString());
        if (value === null) throw TypeError('Invalid Codex frame');
        const method = prop(value,'method'), params = prop(value,'params');
        if(method) {
          const started = prop(params,'thread'), startedId = prop(started,'id');
          if(method==='thread/started' && !thread && prop(started,'ephemeral') === false && prop(started,'cwd') === options.cwd && typeof startedId === 'string' && /^[a-f0-9-]{36}$/.test(startedId)) { thread=startedId; identify(); conversationListeners.forEach(fn=>fn(startedId)); }
          if(prop(params,'threadId') === thread) {
            if (params === null || params === undefined) throw TypeError('Invalid Codex notification');
            const turn = prop(params,'turn');
            const turnId = prop(turn,'id') || 'active';
            if(method === 'turn/started' && !activeTurns.has(turnId)) {
              const queued = queuedTurns.values().next();
              if (!queued.done) queuedTurns.delete(queued.value); else activity('turn-start');
              activeTurns.add(turnId); failed=false;
            }
            if(method === 'turn/completed') {
              if (activeTurns.delete(turnId)) activity('turn-end');
              failed=prop(turn,'status') === 'failed' && queuedTurns.size===0;
            }
            const item = prop(params,'item'), itemType = prop(item,'type'), itemId = prop(item,'id');
            if (item && typeof itemType === 'string' && ['commandExecution','mcpToolCall','dynamicToolCall','webSearch','imageGeneration'].includes(itemType)) {
              if (method === 'item/started' && !activeTools.has(itemId)) { activeTools.add(itemId); activity('tool-start'); }
              if (method === 'item/completed' && activeTools.delete(itemId)) activity('tool-end');
            }
          }
          return;
        }
        const id = prop(value,'id');
        const pending=typeof id === 'number' ? requests.get(id) : undefined;
        if(!pending || typeof id !== 'number')return;
        clearTimeout(pending.timer);requests.delete(id);
        if(prop(value,'error'))pending.reject(Error('Codex request failed'));else pending.resolve(prop(value,'result'));
      } catch { finishFromEvent(1); }
    });
    await new Promise<void>((resolve,reject)=>{ws.once('open',()=>resolve());ws.once('error',reject);});
    ws.on('error',()=>finishFromEvent(1));
    ws.on('close',()=>{socketClosed=true;if(!stopped)finishFromEvent(1);});
    if(stopped)throw Error('Codex stopped');
    await rpc('initialize',{clientInfo:{name:'noscratch',version:'0.3.0'},capabilities:{experimentalApi:true}});
    ws.send(JSON.stringify({method:'initialized',params:{}}));
    const resolvedConfig=await rpc('config/read',{includeLayers:false,cwd:options.cwd});
    if (resolvedConfig === null || resolvedConfig === undefined) throw TypeError('Invalid Codex config');
    if (noMcp) assertCodexNoMcp(prop(resolvedConfig,'config'));
    else assertCodexMcpIsolation(prop(resolvedConfig,'config'),options.mcp?.endpoint);
    if(stopped)throw Error('Codex stopped');
    const owned=spawnPty(executable,[...configuredArgs,...(resuming
      ? ['resume','--remote',endpoint,'--no-alt-screen','-C',options.cwd,resuming]
      : ['--remote',endpoint,'--no-alt-screen','--sandbox','danger-full-access','--ask-for-approval','never','-C',options.cwd,prompt])],{...options,...size,env});
    pty=owned;
    owned.onData(emit);owned.onExit(({exitCode})=>{ptyExited=true;finishFromEvent(exitCode);});
    // A resumed thread may not announce itself again; it is ready once the app server has it loaded.
    // The TUI can wait on the person (a trust or update question), so polling slows down but never gives up.
    if(resuming)void (async()=>{
      const fastUntil=Date.now()+20000;
      while(!stopped){
        const loaded=prop(await rpc('thread/loaded/list',{}).catch(()=>null),'data');
        if(Array.isArray(loaded)&&loaded.includes(resuming)){identify();return;}
        await new Promise<void>(r=>{const timer=setTimeout(r,Date.now()<fastUntil?250:2000);timer.unref();});
      }
    })();
  })();
  ready.catch(()=>{if(!stopped){failed=true;emit('\r\nCodexの起動に失敗しました。新しいセッションで再試行してください。\r\n');finishFromEvent(1);}});
  let queue: Promise<void>=Promise.resolve();
  return {
    closed,
    get conversationId(){return thread;},
    get failed(){return failed;},
    get ready(){return !stopped && !!pty;},
    write(data){if(!stopped)pty?.write(data);}, resize(cols,rows){size={cols,rows};if(!stopped)pty?.resize(cols,rows);},
    enqueue(text){
      if (stopped) return Promise.reject(Error('Codex stopped'));
      const queuedToken = beginQueued();
      const task=queue.then(async()=>{await ready;await Promise.race([identified,new Promise<never>((_,reject)=>{const timer=setTimeout(()=>reject(Error('Codexの開始を待っています。')),20000);timer.unref();})]);if(stopped)throw Error('Codex stopped');
        failed=false;
        await new Promise<void>((resolve,reject)=>execFile(executable,[...(started?.args ?? []),'queue','--remote',endpoint,'--thread',String(thread),'--message',text],{cwd:options.cwd,env:started?.env,timeout:20000,maxBuffer:1024*1024},(error)=>{if(error){reject(Error('Codexに追加の依頼を渡せませんでした。'));}else resolve();}));
      });
      const observed=task.catch((error: unknown)=>{cancelQueued(queuedToken);failed=true;throw error;});
      queue=observed.catch(()=>{});return observed;
    },
    kill(){const failures=finish(0);if(failures.length)throw new AggregateError(failures,'Codex cleanup incomplete: '+failures.map(error=>error.message).join('; '));}, pause(){pty?.pause?.();},resume(){pty?.resume?.();},
    onActivity(fn){
      if (stopped) return {dispose(){}};
      activityListeners.add(fn);
      for (let i=0; i<queuedTurns.size+activeTurns.size; i++) fn({type:'turn-start'});
      for (let i=0; i<activeTools.size; i++) fn({type:'tool-start'});
      return {dispose(){activityListeners.delete(fn);}};
    },
    onConversation(fn){conversationListeners.add(fn);return {dispose(){conversationListeners.delete(fn);}};},
    onData(fn){if(!stopped)dataListeners.add(fn);return {dispose(){dataListeners.delete(fn);}};},
    onExit(fn){if(exitResult)fn(exitResult);else exitListeners.add(fn);return {dispose(){exitListeners.delete(fn);}};},
  };
}
