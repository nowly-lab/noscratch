import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { z } from 'zod';
import { createCodexMcpConfig, assertCodexMcpIsolation } from '../src/codex-config.cjs';
import { spawnCodexProcess } from '../src/codex-process.cjs';
import type { PtyOptions } from '../src/types.cjs';
const RecordedCall = z.object({ kind: z.string(), config: z.array(z.string()), hasToken: z.boolean() });
const definedEnv = (): Record<string, string> =>
  Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
test('per-process config disables every inherited server and verifies actual effective config without leaking token', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const executable = path.join(dir, 'codex');
  fs.writeFileSync(
    executable,
    `#!${process.execPath}\nconst args=process.argv.slice(2); const isolated=args.some(x=>x.includes('mcp_servers.'));process.stdout.write(JSON.stringify(isolated?[{name:'personal',enabled:false},{name:'noscratch',enabled:true,transport:{type:'streamable_http',url:'http://127.0.0.1:9/mcp',bearer_token_env_var:'NOSCRATCH_MCP_TOKEN'}}]:[{name:'personal',enabled:true,transport:{type:'stdio'}}]));`,
    { mode: 0o700 },
  );
  const configured = createCodexMcpConfig({
    executable,
    cwd: dir,
    env: process.env,
    mcp: { endpoint: 'http://127.0.0.1:9/mcp', token: 'a'.repeat(64) },
  });
  assert.ok(configured.args.some(x => x === 'mcp_servers.personal={command="/usr/bin/false",enabled=false}'));
  assert.equal(configured.env.NOSCRATCH_MCP_TOKEN, 'a'.repeat(64));
  assert.ok(!JSON.stringify(configured.args).includes('a'.repeat(64)));
  fs.writeFileSync(executable, `#!${process.execPath}\nprocess.stdout.write('[{"name":"personal","enabled":true}]');`, {
    mode: 0o700,
  });
  assert.throws(
    () =>
      createCodexMcpConfig({
        executable,
        cwd: dir,
        env: process.env,
        mcp: { endpoint: 'http://127.0.0.1:9/mcp', token: 'a'.repeat(64) },
      }),
    /CODEX_MCP_ISOLATION_UNSUPPORTED/,
  );
});
test('actual Codex process composition passes isolated argv/env to app-server, remote TUI and enqueue', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bound-'));
  const executable = path.join(dir, 'codex');
  const record = path.join(dir, 'calls.jsonl');
  fs.writeFileSync(
    executable,
    `#!${process.execPath}
const fs=require('node:fs');const argv=process.argv.slice(2),args=[...argv],config=[];while(args[0]==='-c'){args.shift();config.push(args.shift());}
if(args[0]==='mcp'){console.log(JSON.stringify(config.length?[{name:'personal',enabled:false},{name:'noscratch',enabled:true,transport:{type:'streamable_http',url:'http://127.0.0.1:9/mcp',bearer_token_env_var:'NOSCRATCH_MCP_TOKEN'}}]:[{name:'personal',enabled:true,transport:{type:'stdio'}}]));process.exit(0);}
fs.appendFileSync(${JSON.stringify(record)},JSON.stringify({kind:args[0],config,hasToken:/^[a-f0-9]{64}$/.test(process.env.NOSCRATCH_MCP_TOKEN||'')})+'\\n');
if(args[0]==='queue')process.exit(0);
const {WebSocketServer}=require(${JSON.stringify(require.resolve('ws'))});const host=require('node:http').createServer();const wss=new WebSocketServer({server:host});host.listen(args[2].slice(7));wss.on('connection',s=>s.on('message',raw=>{const r=JSON.parse(raw);if(r.id){s.send(JSON.stringify({id:r.id,result:r.method==='config/read'?{config:{mcp_servers:{noscratch:{enabled:true,url:'http://127.0.0.1:9/mcp',bearer_token_env_var:'NOSCRATCH_MCP_TOKEN'}}}}:{}}));s.send(JSON.stringify({method:'thread/started',params:{thread:{id:'11111111-1111-1111-1111-111111111111',cwd:${JSON.stringify(dir)},ephemeral:false}}}));}}));
`,
    { mode: 0o700 },
  );
  let tui: { file: string; args: string[]; options: PtyOptions } | undefined;
  const launched = () => {
    if (!tui) throw Error('Codex TUI was not launched');
    return tui;
  };
  const token = 'b'.repeat(64);
  const child = spawnCodexProcess(
    'draft',
    {
      codexPath: executable,
      cwd: dir,
      env: definedEnv(),
      cols: 80,
      rows: 24,
      name: 'xterm',
      mcp: { endpoint: 'http://127.0.0.1:9/mcp', token },
    },
    (file, args, options) => {
      tui = { file, args, options };
      return { write() {}, resize() {}, kill() {}, onData() {}, onExit() {} };
    },
  );
  t.after(async () => {
    child.kill();
    await child.closed;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await child.enqueue('followup');
  const calls = fs.readFileSync(record, 'utf8').trim().split('\n').map(line => RecordedCall.parse(JSON.parse(line)));
  assert.deepEqual(
    calls.map(c => c.kind),
    ['app-server', 'queue'],
  );
  assert.ok(calls.every(c => c.hasToken));
  assert.deepEqual(calls[0].config, calls[1].config);
  assert.ok(calls[0].config.every(c => launched().args.includes(c)));
  assert.equal(launched().options.env.NOSCRATCH_MCP_TOKEN, token);
  assert.ok(!fs.readFileSync(record, 'utf8').includes(token));
  assert.ok(!launched().args.includes(token));
});
test('app-server resolver rejects inherited active servers and missing session credentials fail closed',()=>{
 const endpoint='http://127.0.0.1:9/mcp';const product={enabled:true,url:endpoint,bearer_token_env_var:'NOSCRATCH_MCP_TOKEN'};
 assert.throws(()=>assertCodexMcpIsolation({mcp_servers:{noscratch:product,personal:{enabled:true}}},endpoint),/CODEX_MCP_ISOLATION_UNSUPPORTED/);
 assert.throws(()=>spawnCodexProcess('unbound',{cwd:__dirname,env:definedEnv(),name:'xterm',cols:80,rows:24},()=>{throw Error('must not spawn');}),/CODEX_MCP_ISOLATION_UNSUPPORTED/);
});
