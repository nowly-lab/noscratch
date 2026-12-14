import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {Terminal} from '@xterm/headless';
import {makeRuntime,type MakeRuntimeOptions} from './fixtures/runtime.cjs';
import type {Activity,PtyExit,Response,RuntimeDiagnostic,ServerEvent,Session,TerminalEvent} from '../src/types.cjs';
const HOUR=3_600_000;
function defined<T>(value:T|null|undefined,what:string):T{if(value===null||value===undefined)throw Error('Missing '+what);return value;}
const session=(r:Response):Session=>{if(r.ok&&r.value&&'id' in r.value)return r.value;throw Error('Expected a session response');};
const code=(r:Response):string|undefined=>r.ok?undefined:r.code;
async function harness(t:TestContext,options:MakeRuntimeOptions={}){
 let now=0;
 const rt=await makeRuntime({now:()=>now,...options});t.after(()=>rt.cleanup());
 const create=async(id='a',extra:Record<string,string>={})=>{const r=await rt.command('a','create',{requestId:id,cwd:rt.profile,title:id,...extra});assert.equal(r.ok,true);return {sessionId:session(r).id,generation:session(r).generation};};
 return {...rt,create,advance(ms:number){now+=ms;},reap:()=>rt.manager.reapIdle(now),time:()=>now};
}
test('idleBoundaries: attach/control/resize and disconnect do not prolong; interaction and input do',async t=>{
 const h=await harness(t);const a=await h.create();
 h.advance(HOUR-1);
 await h.command('a','attach',a);await h.command('a','control',a);await h.command('a','resize',{...a,cols:80,rows:24});h.manager.disconnect('a');
 assert.deepEqual(await h.reap(),[]);h.advance(1);assert.deepEqual(await h.reap(),[a.sessionId]);
 assert.equal(code(await h.command('b','attach',a)),'NOT_FOUND');
 const b=await h.create('b');h.advance(HOUR-1);assert.equal((await h.command('b','interaction',b)).ok,true);
 h.advance(HOUR-1);assert.deepEqual(await h.reap(),[]);h.advance(1);assert.deepEqual(await h.reap(),[b.sessionId]);
 const c=await h.create('c');h.advance(HOUR-1);await h.command('b','input',{...c,data:'user'});h.advance(1);assert.deepEqual(await h.reap(),[]);
});
test('busy/queued/tool turns survive sleep; end starts a fresh hour; unknown busy emits diagnosis',async t=>{
 const h=await harness(t);const a=await h.create();
 await h.manager.recordActivity(a.sessionId,'turn-start',h.time());await h.manager.recordActivity(a.sessionId,'tool-start',h.time());
 h.advance(4*HOUR);assert.deepEqual(await h.reap(),[]);
 await h.manager.recordActivity(a.sessionId,'turn-end',h.time());h.advance(HOUR);assert.deepEqual(await h.reap(),[]);
 await h.manager.recordActivity(a.sessionId,'tool-end',h.time());h.advance(HOUR-1);assert.deepEqual(await h.reap(),[]);h.advance(1);assert.deepEqual(await h.reap(),[a.sessionId]);

});
test('clock reversal is clamped, late callbacks cannot revive removed sessions, slots are freed',async t=>{
 const h=await harness(t);const events:ServerEvent[]=[];h.manager.subscribe(e=>events.push(e));
 const targets:{sessionId:string;generation:string}[]=[];for(let i=0;i<24;i++)targets.push(await h.create(String(i)));
 assert.equal(code(await h.command('a','create',{requestId:'limit',cwd:h.profile,title:'limit'})),'LIMIT');
 h.advance(-HOUR);assert.deepEqual(await h.reap(),[]);h.advance(2*HOUR);
 assert.equal((await h.reap()).length,24);h.processes[0].emit('late output');h.processes[0].lateExit?.();
 await new Promise(r=>setImmediate(r));assert.equal(h.manager.list().length,0);
 assert.equal(events.filter(e=>e.type==='removed').length,24);
 const count=events.length;await h.manager.recordActivity(targets[0].sessionId,'turn-start',h.time());assert.equal(events.length,count);
 const fresh=await h.create('fresh');await h.command('a','stop',{...fresh,requestId:'stop'});
 assert.equal(h.manager.list().length,0);const last=events.at(-1);assert.equal(last?.type==='removed'?last.reason:undefined,'stopped');
});
test('backend activity subscription protects initial/queued turns and disposes on removal',async t=>{
 let activity:((event:{type:Activity})=>void)|undefined,disposed=0,exit:((event:PtyExit)=>void)|undefined;
 const h=await harness(t,{spawnReply:()=>({write(){},resize(){},kill(){exit?.({exitCode:0});},onData(){},onExit(fn){exit=fn;},onActivity(fn){activity=fn;fn({type:'turn-start'});return {dispose(){disposed++;}};}})});
 const a=await h.create('codex',{codexPrompt:'reply'});h.advance(3*HOUR);assert.deepEqual(await h.reap(),[]);
 defined(activity,'activity listener')({type:'turn-end'});await h.manager.recordActivity(a.sessionId,'interaction',h.time());h.advance(HOUR);assert.deepEqual(await h.reap(),[a.sessionId]);assert.equal(disposed,1);
 defined(activity,'activity listener')({type:'turn-start'});assert.deepEqual(h.manager.list(),[]);
});

test('unknown backend busy state defers collection and exposes diagnostic',async t=>{
 const h=await harness(t,{spawnReply:()=>({write(){},resize(){},kill(){},onData(){},onExit(){}})});
 const a=await h.create('unknown',{codexPrompt:'untracked codex'});h.advance(2*HOUR);assert.deepEqual(await h.reap(),[]);
 assert.deepEqual(h.manager.diagnostics(),[{sessionId:a.sessionId,code:'BUSY_UNKNOWN'}]);
 await h.manager.recordActivity(a.sessionId,'turn-start',h.time());assert.deepEqual(h.manager.diagnostics(),[]);
 await h.manager.recordActivity(a.sessionId,'turn-end',h.time());h.advance(HOUR);assert.deepEqual(await h.reap(),[a.sessionId]);
});
test('runtime sweeps every 10 seconds and does not keep idle sessions alive for connected clients',async t=>{
 const h=await harness(t);t.mock.timers.enable({apis:['setInterval']});
 await h.start();await h.create('sweep');
 h.advance(HOUR);t.mock.timers.tick(9999);assert.equal(h.manager.list().length,1);
 t.mock.timers.tick(1);await new Promise(r=>setImmediate(r));assert.equal(h.manager.list().length,0);
});
test('teardown attempts every resource and notifies all clients after subscription/kill failures',async t=>{
 const original=Terminal.prototype.dispose;let parsers=0;
 t.mock.method(Terminal.prototype,'dispose',function(this:Terminal){parsers++;return original.call(this);});
 const calls:string[]=[],diagnostics:RuntimeDiagnostic[]=[];let spawned=0;
 const h=await harness(t,{onDiagnostic:diagnostic=>diagnostics.push(diagnostic),spawnReply:()=>{
  const id=++spawned;let dataAttempts=0,killAttempts=0;
  return {write(){},resize(){},onActivity(){return {dispose(){calls.push('activity'+id);}};},onData(){return {dispose(){calls.push('data'+id);if(id===1&&++dataAttempts===1)throw Error('subscription failed');}};},onExit(){return {dispose(){calls.push('exit'+id);}};},kill(){calls.push('kill'+id);if(id===1&&++killAttempts===1)throw Error('kill failed');}};
 }});
 const first=await h.create('first',{codexPrompt:'reply'}),second=await h.create('second',{codexPrompt:'reply'});
 h.manager.subscribe(event=>{if(event.type==='removed')throw Error('observer failed');});
 const removed:Extract<TerminalEvent,{type:'removed'}>[]=[];h.manager.subscribe(event=>{if(event.type==='removed')removed.push(event);});
 h.advance(HOUR);assert.deepEqual(await h.reap(),[first.sessionId,second.sessionId]);
 assert.equal(h.manager.list().length,0);assert.equal(parsers,2);
 assert.deepEqual(calls,['activity1','data1','exit1','kill1','activity2','data2','exit2','kill2']);
 assert.deepEqual(removed.map(event=>event.sessionId),[first.sessionId,second.sessionId]);
 assert.ok(diagnostics.some(d=>d.code==='TEARDOWN_FAILED'&&d.phase==='subscription'&&d.message==='subscription failed'));
 assert.ok(diagnostics.some(d=>d.code==='TEARDOWN_FAILED'&&d.phase==='pty'&&d.message==='kill failed'));
 assert.ok(diagnostics.some(d=>d.code==='TEARDOWN_FAILED'&&d.phase==='notification'));
 assert.ok(h.manager.diagnostics().some(d=>d.code==='TEARDOWN_FAILED'&&d.phase==='pty'&&d.pending));
 assert.deepEqual(await h.reap(),[]);assert.equal(calls.filter(call=>call==='kill1').length,2);
 assert.equal(calls.filter(call=>call==='data1').length,2);assert.equal(parsers,2);assert.equal(removed.length,2);
 assert.ok(h.manager.diagnostics().some(d=>d.code==='TEARDOWN_FAILED'&&d.phase==='pty'&&!d.pending));
});
test('failed child kills retain all owned slots until a later sweep recovers them',async t=>{
 const h=await harness(t,{onDiagnostic(){},spawnReply:()=>{let attempts=0;return {write(){},resize(){},onData(){},onExit(){},onActivity(){return {dispose(){}};},kill(){if(++attempts===1)throw Error('transient kill failure');}};}});
 for(let i=0;i<24;i++)await h.create('owned-'+i,{codexPrompt:'reply'});
 h.advance(HOUR);assert.equal((await h.reap()).length,24);assert.equal(h.manager.list().length,0);
 assert.equal(code(await h.command('a','create',{requestId:'still-owned',cwd:h.profile,title:'Blocked'})),'LIMIT');
 assert.equal(h.manager.diagnostics().filter(d=>d.code==='TEARDOWN_FAILED'&&d.pending).length,24);
 assert.deepEqual(await h.reap(),[]);assert.ok(h.manager.diagnostics().every(d=>!(d.code==='TEARDOWN_FAILED'&&d.pending)));
 await h.create('recovered');
});
