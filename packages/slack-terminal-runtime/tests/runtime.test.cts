import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeRuntime } from './fixtures/runtime.cjs';
import { upstream, target } from './provider-harness.cjs';
import type { ProviderSupervisor, PtyOptions, RuntimeDiagnostic } from '../src/runtime.cjs';
import type { PtyExit, Response, Session } from '../src/types.cjs';
function defined<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw Error('Missing ' + what);
  return value;
}
const session = (r: Response): Session => { if (r.ok && r.value && 'id' in r.value) return r.value; throw Error('Expected a session response'); };
const code = (r: Response): string | undefined => r.ok ? undefined : r.code;
const idleStatus = { status: () => ({ state: 'ready', generation: null }), subscribeStatus: () => () => {} };
const boundProvider = async (): Promise<ProviderSupervisor & Awaited<ReturnType<typeof upstream>>> => {
  const h = await upstream();
  return { ...h, start: async () => {}, stop: () => h.disconnect() };
};

test('runtime starts without Electron and stop releases its listener and owned terminals', async () => {
  const rt = await makeRuntime();
  try {
    assert.deepEqual(rt.electronImports, []);
    assert.equal(rt.manager.appId, rt.instanceId);
    const descriptor = await rt.start();
    assert.match(descriptor.endpoint, /^ws:\/\/127\.0\.0\.1:\d+\/terminal$/);
    assert.equal(descriptor.instanceId, rt.instanceId);
    assert.equal((await rt.start()).endpoint, descriptor.endpoint);
    const session = await rt.command('client', 'create', { requestId: 'create', cwd: rt.profile, title: 'Owned' });
    assert.equal(session.ok, true);
    assert.equal(rt.liveOwnedChildren(), 1);
    await rt.stop();
    assert.equal(rt.server.status().running, false);
    assert.equal(rt.liveOwnedChildren(), 0);
    assert.deepEqual(rt.electronImports, []);
    assert.equal(fs.existsSync(path.join(rt.profile, 'extension-connection.json')), false);
  } finally {
    await rt.cleanup();
  }
});

test('runtime import neither creates settings nor spawns processes', () => {
  assert.doesNotThrow(() => execFileSync(process.execPath, [path.join(__dirname, 'fixtures', 'runtime-import-probe.cjs')], { stdio: 'pipe' }));
});
test('idle sweep failures are reported instead of silently discarded', async (t) => {
  const diagnostics: RuntimeDiagnostic[] = [];
  const rt = await makeRuntime({ onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) });
  t.after(() => rt.cleanup());
  t.mock.timers.enable({ apis: ['setInterval'] });
  await rt.start();
  for (const mode of ['rejection', 'throw'] as const) {
    rt.manager.reapIdle = () => {
      if (mode === 'throw') throw Error(mode);
      return Promise.reject(Error(mode));
    };
    t.mock.timers.tick(10_000);
    await new Promise((r) => setImmediate(r));
    assert.ok(diagnostics.some((d) => d.code === 'IDLE_SWEEP_FAILED' && d.message === mode));
  }
});
test('runtime consumes provider factory and owns exactly one start and stop', async (t) => {
  const calls: string[] = [];
  const provider: ProviderSupervisor = {
    start: async () => {
      calls.push('start');
    },
    stop: async () => {
      calls.push('stop');
    },
    ...idleStatus,
  };
  const rt = await makeRuntime({
    providerFactory: () => {
      calls.push('factory');
      return provider;
    },
  });
  t.after(() => rt.cleanup());
  assert.deepEqual(calls, []);
  await Promise.all([rt.start(), rt.start()]);
  assert.deepEqual(calls, ['factory', 'start']);
  await rt.stop();
  assert.deepEqual(calls, ['factory', 'start', 'stop']);
});
test('stop while terminal listener starts cancels readiness and tears down provider and listener', async (t) => {
  const provider: ProviderSupervisor = { start: async () => {}, stop: async () => {}, ...idleStatus };
  const rt = await makeRuntime({ providerFactory: () => provider });
  t.after(() => rt.cleanup());
  const start = rt.server.start;
  let release: (() => void) | undefined, entered: (() => void) | undefined;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  rt.server.start = async () => {
    defined(entered, 'start entry')();
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return start();
  };
  const starting = rt.start();
  await waiting;
  const stopping = rt.stop();
  defined(release, 'start release')();
  await assert.rejects(starting, /STOPPED/);
  await stopping;
  assert.equal(rt.server.status().running, false);
});
test('runtime mounts authenticated MCP before descriptor readiness and injects/revokes reply credentials',async t=>{
 const provider=await boundProvider();
 let launch:PtyOptions|undefined,replyExit:((event:PtyExit)=>void)|undefined;const rt=await makeRuntime({providerFactory:()=>provider,spawnReply:(_prompt,options)=>{launch=options;return{write(){},resize(){},kill(){},onData(){},onExit(fn){replyExit=fn;}};}});t.after(()=>rt.cleanup());const mcp=()=>defined(launch?.mcp,'reply MCP credential');
 const descriptor=await rt.start();assert.match(descriptor.mcpEndpoint ?? '',/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);assert.ok(descriptor.capabilities.includes('mcp'));
 assert.equal((await fetch(defined(descriptor.mcpEndpoint,'MCP endpoint'))).status,401);
 const credentialRef=rt.replyBindings.registerCapture({target,tabId:7,principal:'user',expiresAt:1000});
 const result=await rt.manager.createReplySession('client',{op:'create',appId:rt.instanceId,requestId:'create-bound',cwd:rt.profile,title:'reply',codexPrompt:'draft'},{target,credentialRef},'user');
 assert.equal(result.ok,true);assert.equal(mcp().endpoint,descriptor.mcpEndpoint);assert.ok(rt.replyBindings.resolve(mcp().token));
 const status=await provider.status();await provider.restart();assert.notEqual(provider.status().generation,status.generation);assert.ok(rt.replyBindings.resolve(mcp().token));
 await rt.command('client','stop',{requestId:'stop-bound',sessionId:session(result).id,generation:session(result).generation});assert.equal(rt.replyBindings.resolve(mcp().token),null);
});
for(const mode of ['synchronous','asynchronous'])test(`reply ${mode} spawn failure revokes the claimed credential`,async t=>{
 const provider=await boundProvider();let token:string|undefined,exit:((event:PtyExit)=>void)|undefined;
 const rt=await makeRuntime({providerFactory:()=>provider,spawnReply:(_prompt,options)=>{token=defined(options.mcp,'reply MCP credential').token;if(mode==='synchronous')throw Object.assign(Error('isolation unsupported'),{code:'CODEX_MCP_ISOLATION_UNSUPPORTED'});return{write(){},resize(){},kill(){},onData(){},onExit(fn){exit=fn;}};}});t.after(()=>rt.cleanup());await rt.start();const credentialRef=rt.replyBindings.registerCapture({target,tabId:7,principal:'owner',expiresAt:1000});
 const command={op:'create' as const,appId:rt.instanceId,requestId:'failed',cwd:rt.profile,title:'reply',codexPrompt:'draft'};const result=await rt.manager.createReplySession('client',command,{target,credentialRef},'owner');
 if(mode==='synchronous'){assert.equal(code(result),'CODEX_MCP_ISOLATION_UNSUPPORTED');assert.equal(rt.manager.list().length,0);}else{assert.equal(result.ok,true);assert.ok(rt.replyBindings.resolve(defined(token,'reply token')));defined(exit,'reply exit')({exitCode:1});}
 assert.equal(rt.replyBindings.resolve(defined(token,'reply token')),null);assert.throws(()=>rt.replyBindings.claim({sessionId:'another',target,credentialRef,principal:'owner'}),/CAPTURE_USED/);
});
test('natural reply exit discards a waiting send, keeps the reply row and confirmation reports SESSION_ENDED',{timeout:5000},async t=>{
 const provider=await boundProvider();
 provider.setHandler(async call=>({content:[{type:'text',text:JSON.stringify(call.name.endsWith('inspect_context')?(({connectionId,...identity})=>identity)(target):{sent:true})}]}));
 let token:string|undefined,replyExit:((event:PtyExit)=>void)|undefined;
 const rt=await makeRuntime({providerFactory:()=>provider,spawnReply:(_prompt,options)=>{token=options.mcp?.token;return{write(){},resize(){},kill(){},onData(){},onExit(fn){replyExit=fn;}};},resolveCapture:async()=>({target})});
 t.after(()=>rt.cleanup());
 const context={workspaceId:target.workspaceId,workspaceName:'Fixture',channelId:target.conversationId,messageTs:target.messageId,threadTs:target.threadId,messages:[{ts:target.messageId,author:'User',text:'Reply'}],completeness:'complete',note:''};
 const reply=session(await rt.command('panel','reply-start',{requestId:'natural-exit',issuedAt:0,captureId:'capture',context}));
 const descriptor=await rt.start();
 const {Client}=await import('@modelcontextprotocol/sdk/client/index.js');
 const {StreamableHTTPClientTransport}=await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
 const client=new Client({name:'natural-exit-test',version:'1'});t.after(()=>client.close());
 await client.connect(new StreamableHTTPClientTransport(new URL(defined(descriptor.mcpEndpoint,'MCP endpoint')),{requestInit:{headers:{Authorization:`Bearer ${defined(token,'reply MCP token')}`}}}));
 assert.equal((await client.callTool({name:'slack__send_message',arguments:{operationId:'natural-exit-send',text:'draft'}})).isError,false);
 const listed=()=>{const r=rt.replyControl.list();if(!r.ok||!r.value||!('pending' in r.value))throw Error('Expected a reply list');return r.value;};
 const waiting=defined(listed().pending[0],'pending send');
 defined(replyExit,'reply exit callback')({exitCode:0});
 for(let n=0;n<5;n++)await new Promise(r=>setImmediate(r));
 assert.equal(rt.manager.list().find(s=>s.id===reply.id)?.state,'exited');
 assert.deepEqual(listed().pending,[]);
 assert.equal(listed().replies.length,1);
 assert.equal(code(await rt.replyControl.confirm({sessionId:reply.id,sendId:waiting.sendId,text:'draft'})),'SESSION_ENDED');
 assert.equal(provider.calls.filter(call=>call.name==='slack__send_message').length,0);
});
