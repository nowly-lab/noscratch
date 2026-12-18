import {test} from 'node:test';import assert from 'node:assert/strict';import * as fs from 'node:fs';import {z} from 'zod';
import {spawnClaudeProcess} from '../src/claude-process.cjs';
import type {Pty,PtyExit,PtyOptions} from '../src/types.cjs';
const Settings=z.looseObject({disableAllHooks:z.unknown().optional()});
const McpConfig=z.looseObject({mcpServers:z.record(z.string(),z.looseObject({headers:z.looseObject({Authorization:z.unknown().optional()}).optional()}))});
const baseOptions:PtyOptions={cwd:'/tmp',env:{HOME:'/tmp',PATH:'/usr/bin'},cols:80,rows:24,name:'xterm'};
test('Claude TUI uses only private bound MCP and disables inherited tools/settings/hooks',async()=>{let launched:{file:string;args:string[];opts:PtyOptions}|undefined,exit:((event:PtyExit)=>void)|undefined;const child:Pty={write(){},resize(){},kill(){exit?.({exitCode:0});},onData(){return {dispose(){}};},onExit(fn){exit=fn;return {dispose(){}};}};const p=spawnClaudeProcess('fixture prompt',{claudePath:'/fixture/claude',cwd:'/tmp',env:{HOME:'/tmp',PATH:'/usr/bin'},cols:80,rows:24,name:'xterm',mcp:{endpoint:'http://127.0.0.1:123/mcp',token:'fixture-secret'}},(file,args,opts)=>{launched={file,args,opts};return child;});
 assert.ok(launched);assert.equal(launched.file,'/fixture/claude');assert(launched.args.includes('--strict-mcp-config'));assert.equal(launched.args[launched.args.indexOf('--tools')+1],'Read,Glob,Grep');assert.equal(launched.args[launched.args.indexOf('--setting-sources')+1],'');assert.equal(Settings.parse(JSON.parse(launched.args[launched.args.indexOf('--settings')+1])).disableAllHooks,true);assert(!JSON.stringify(launched.args).includes('fixture-secret'));const file=launched.args[launched.args.indexOf('--mcp-config')+1];assert.equal(fs.statSync(file).mode&0o777,0o600);const cfg=McpConfig.parse(JSON.parse(fs.readFileSync(file,'utf8')));assert.deepEqual(Object.keys(cfg.mcpServers),['noscratch']);assert.equal(cfg.mcpServers.noscratch?.headers?.Authorization,'Bearer fixture-secret');assert.equal(p.ready,true);p.kill();await p.closed;assert.equal(fs.existsSync(file),false);});
test('Claude rejects nonlocal/unbound MCP config before creating any child',()=>{for(const mcp of [undefined,{endpoint:'https://external.invalid/mcp',token:'x'}])assert.throws(()=>spawnClaudeProcess('x',{...baseOptions,mcp},()=>assert.fail('spawned')));});
const mcp={endpoint:'http://127.0.0.1:123/mcp',token:'fixture-secret'};
const launch=(prompt:string,conversation?:PtyOptions['conversation'])=>{let args:string[]=[];const child:Pty={write(){},resize(){},kill(){},onData(){return {dispose(){}};},onExit(){return {dispose(){}};}};const p=spawnClaudeProcess(prompt,{...baseOptions,claudePath:'/fixture/claude',mcp,...(conversation?{conversation}:{})},(_file,a)=>{args=a;return child;});return {p,args};};
test('a new Claude reply runs under a chosen session id and keeps its prompt',()=>{
 const {p,args}=launch('fixture prompt',{id:'2f1f8f86-5b0f-4b55-9f43-6b9f1a0d1c11',resume:false});
 assert.equal(args[args.indexOf('--session-id')+1],'2f1f8f86-5b0f-4b55-9f43-6b9f1a0d1c11');assert(!args.includes('--resume'));
 assert.equal(args.at(-1),'fixture prompt');assert.equal(args.at(-2),'--');assert.equal(p.conversationId,'2f1f8f86-5b0f-4b55-9f43-6b9f1a0d1c11');
});
test('a Claude reply without a chosen id still gets one, so it can be resumed',()=>{
 const {p,args}=launch('fixture prompt');assert.match(p.conversationId,/^[0-9a-f-]{36}$/);assert.equal(args[args.indexOf('--session-id')+1],p.conversationId);
});
test('a resumed Claude reply continues the same session and sends no prompt again',()=>{
 const {p,args}=launch('',{id:'2f1f8f86-5b0f-4b55-9f43-6b9f1a0d1c11',resume:true});
 assert.equal(args[args.indexOf('--resume')+1],'2f1f8f86-5b0f-4b55-9f43-6b9f1a0d1c11');assert(!args.includes('--session-id'));assert(!args.includes('--'));
 assert(args.includes('--strict-mcp-config'));assert.equal(p.conversationId,'2f1f8f86-5b0f-4b55-9f43-6b9f1a0d1c11');
});
test('in no-MCP mode Claude gets no MCP server, no hooks, and may write only its outbox files', () => {
 const outbox={dir:'/p/outbox/s1',send:'/p/outbox/s1/send.md',attachments:'/p/outbox/s1/attachments.txt',knowledge:'/p/outbox/s1/knowledge.md',result:'/p/outbox/s1/result.json',knowledgeDir:'/p/outbox/s1/knowledge'};
 let args:string[]=[];const child:Pty={write(){},resize(){},kill(){},onData(){return {dispose(){}};},onExit(){return {dispose(){}};}};
 spawnClaudeProcess('fixture prompt',{...baseOptions,claudePath:'/fixture/claude',outbox},(_file,a)=>{args=a;return child;});
 const joined=JSON.stringify(args);
 assert(args.includes('--strict-mcp-config'));assert(!args.includes('--mcp-config'));assert(!joined.includes('mcp__'));
 assert.equal(Settings.parse(JSON.parse(args[args.indexOf('--settings')+1])).disableAllHooks,true);
 assert.equal(args[args.indexOf('--setting-sources')+1],'');
 assert.equal(args[args.indexOf('--permission-mode')+1],'dontAsk');
 assert.equal(args[args.indexOf('--add-dir')+1],'/p/outbox/s1');
 assert.equal(args[args.indexOf('--tools')+1],'Read,Glob,Grep,Write');
 // Edit rules govern every file-writing tool; '//' starts an absolute path.
 assert.equal(args[args.indexOf('--allowedTools')+1],'Read,Glob,Grep,Edit(//p/outbox/s1/send.md),Edit(//p/outbox/s1/attachments.txt),Edit(//p/outbox/s1/knowledge.md)');
 assert.equal(args.at(-1),'fixture prompt');
});
test('a no-MCP outbox outside an absolute path is refused before any child starts', () => {
 const outbox={dir:'rel',send:'rel/send.md',attachments:'rel/a',knowledge:'rel/k',result:'rel/r',knowledgeDir:'rel/kd'};
 assert.throws(()=>spawnClaudeProcess('x',{...baseOptions,outbox},()=>assert.fail('spawned')));
});
// The outbox files are named inside --allowedTools rules: a comma, bracket or glob character would
// change the rule, so such a folder is refused (a space is fine: checked with Claude Code 2.1.352).
test('a no-MCP outbox whose path would change the permission rule is refused', () => {
 for(const dir of ['/p/a,b/o','/p/a(b)/o','/p/a*/o','/p/a?/o','/p/a[b]/o','/p/a{b}/o','/p/a\\b/o']){
  const outbox={dir,send:`${dir}/send.md`,attachments:`${dir}/attachments.txt`,knowledge:`${dir}/knowledge.md`,result:`${dir}/result.json`,knowledgeDir:`${dir}/knowledge`};
  assert.throws(()=>spawnClaudeProcess('x',{...baseOptions,outbox},()=>assert.fail('spawned')),/OUTBOX_PATH_UNSUPPORTED|使えない文字/,dir);
 }
 const dir='/p/with space/o';
 let args:string[]=[];
 spawnClaudeProcess('x',{...baseOptions,outbox:{dir,send:`${dir}/send.md`,attachments:`${dir}/attachments.txt`,knowledge:`${dir}/knowledge.md`,result:`${dir}/result.json`,knowledgeDir:`${dir}/knowledge`}},(_f,a)=>{args=a;return{write(){},resize(){},kill(){},onData(){},onExit(){}};});
 assert.ok(args.some(arg=>arg.includes('Edit(//p/with space/o/send.md)')));
});
