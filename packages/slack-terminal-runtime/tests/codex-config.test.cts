import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { z } from 'zod';
import { createCodexMcpConfig, assertCodexMcpIsolation, createCodexNoMcpConfig, createCodexNoMcpConfigAsync, assertCodexNoMcp } from '../src/codex-config.cjs';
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
  // Noscratch uses no hooks: Codex turns them on by default, so every reply turns them off.
  assert.ok(configured.args.includes('features.hooks=false'));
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

// A fake codex whose `mcp list` reports the servers still enabled after the -c overrides.
const fakeCodex = (dir: string, enabledAfter: string[]) => {
  const executable = path.join(dir, 'codex');
  fs.writeFileSync(executable, `#!${process.execPath}\nconst args=process.argv.slice(2);const isolated=args.some(x=>x.startsWith('mcp_servers.'));const on=${JSON.stringify(enabledAfter)};process.stdout.write(JSON.stringify([{name:'personal',transport:{type:'stdio'}},{name:'remote',transport:{type:'streamable_http'}}].map(s=>({...s,enabled:isolated?on.includes(s.name):true}))));`, { mode: 0o700 });
  return executable;
};
test('no-MCP mode turns every Codex MCP server off, adds none, and turns hooks, apps and plugins off', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-nomcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const executable = fakeCodex(dir, []);
  for (const configured of [createCodexNoMcpConfig({ executable, cwd: dir, env: { PATH: '/bin', NOSCRATCH_MCP_TOKEN: 'x' } }), await createCodexNoMcpConfigAsync({ executable, cwd: dir, env: { PATH: '/bin', NOSCRATCH_MCP_TOKEN: 'x' } })]) {
    assert.ok(configured.args.includes('mcp_servers.personal={command="/usr/bin/false",enabled=false}'));
    assert.ok(configured.args.includes('mcp_servers.remote={url="http://127.0.0.1:9/disabled",enabled=false}'));
    assert.ok(!JSON.stringify(configured.args).includes('noscratch'));
    for (const feature of ['hooks', 'apps', 'plugins']) assert.ok(configured.args.includes(`features.${feature}=false`), feature);
    assert.equal(configured.env.NOSCRATCH_MCP_TOKEN, undefined);
  }
  // A Codex that keeps a server on despite the overrides is never started.
  assert.throws(() => createCodexNoMcpConfig({ executable: fakeCodex(dir, ['remote']), cwd: dir, env: {} }), /CODEX_MCP_ISOLATION_UNSUPPORTED/);
});
test('the app server must report no MCP server and hooks off before a no-MCP Codex reply starts', () => {
  assertCodexNoMcp({ mcp_servers: { personal: { enabled: false } }, features: { hooks: false } });
  assertCodexNoMcp({});
  assert.throws(() => assertCodexNoMcp({ mcp_servers: { personal: { enabled: true } }, features: { hooks: false } }), /CODEX_MCP_ISOLATION_UNSUPPORTED/);
  assert.throws(() => assertCodexNoMcp({ mcp_servers: {}, features: { hooks: true } }), /CODEX_MCP_ISOLATION_UNSUPPORTED/);
});
test('a no-MCP Codex reply starts its app server and TUI with every MCP server off and no token', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-nomcp-run-'));
  const executable = path.join(dir, 'codex');
  const record = path.join(dir, 'calls.jsonl');
  fs.writeFileSync(
    executable,
    `#!${process.execPath}
const fs=require('node:fs');const argv=process.argv.slice(2),args=[...argv],config=[];while(args[0]==='-c'){args.shift();config.push(args.shift());}
if(args[0]==='mcp'){console.log(JSON.stringify([{name:'personal',enabled:!config.length,transport:{type:'stdio'}}]));process.exit(0);}
fs.appendFileSync(${JSON.stringify(record)},JSON.stringify({kind:args[0],config,hasToken:'NOSCRATCH_MCP_TOKEN' in process.env})+'\\n');
const {WebSocketServer}=require(${JSON.stringify(require.resolve('ws'))});const host=require('node:http').createServer();const wss=new WebSocketServer({server:host});host.listen(args[2].slice(7));wss.on('connection',s=>s.on('message',raw=>{const r=JSON.parse(raw);if(r.id){s.send(JSON.stringify({id:r.id,result:r.method==='config/read'?{config:{mcp_servers:{personal:{enabled:false}},features:{hooks:false}}}:{}}));}}));
`,
    { mode: 0o700 },
  );
  let tui: { args: string[]; options: PtyOptions } | undefined;
  const outbox = { dir, send: path.join(dir, 'send.md'), attachments: path.join(dir, 'attachments.txt'), knowledge: path.join(dir, 'knowledge.md'), result: path.join(dir, 'result.json'), knowledgeDir: path.join(dir, 'knowledge') };
  const child = spawnCodexProcess('draft', { codexPath: executable, cwd: dir, env: { ...definedEnv(), NOSCRATCH_MCP_TOKEN: 'leak' }, cols: 80, rows: 24, name: 'xterm', outbox }, (_file, args, options) => {
    tui = { args, options };
    return { write() {}, resize() {}, kill() {}, onData() {}, onExit() {} };
  });
  t.after(async () => { child.kill(); await child.closed; fs.rmSync(dir, { recursive: true, force: true }); });
  for (let i = 0; i < 200 && !tui; i++) await new Promise(resolve => setTimeout(resolve, 25));
  const launched = tui;
  if (!launched) throw Error('Codex TUI was not launched');
  assert.ok(launched.args.includes('features.hooks=false'));
  assert.ok(launched.args.includes('features.apps=false'));
  assert.ok(!JSON.stringify(launched.args).includes('noscratch'));
  assert.equal(launched.options.env.NOSCRATCH_MCP_TOKEN, undefined);
  const calls = fs.readFileSync(record, 'utf8').trim().split('\n').map(line => RecordedCall.parse(JSON.parse(line)));
  assert.equal(calls[0]?.kind, 'app-server');
  assert.equal(calls[0]?.hasToken, false);
});

// Codex refuses a -c key it does not know. A Codex that predates a feature cannot have it on, so
// its key is left out instead of refusing every reply; anything else it refuses still fails.
const olderCodex = (dir: string, unknown: string[]) => {
  const executable = path.join(dir, 'codex-old');
  fs.writeFileSync(executable, `#!${process.execPath}\nconst args=process.argv.slice(2);const bad=args.find(x=>${JSON.stringify(unknown)}.some(k=>x.startsWith(k+'=')));if(bad){process.stderr.write('Error: unknown configuration field \`'+bad.split('=')[0]+'\` for -c/--config. Use a dedicated flag or set the key in config.toml.\\n');process.exit(1);}const isolated=args.some(x=>x.startsWith('mcp_servers.'));process.stdout.write(JSON.stringify([{name:'personal',enabled:!isolated,transport:{type:'stdio'}}].concat(args.some(x=>x.startsWith('mcp_servers.noscratch='))?[{name:'noscratch',enabled:true,transport:{type:'streamable_http',url:'http://127.0.0.1:4100/mcp',bearer_token_env_var:'NOSCRATCH_MCP_TOKEN'}}]:[])));`, { mode: 0o700 });
  return executable;
};
test('a Codex that predates a feature key still starts, without that key', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-old-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mcp = { endpoint: 'http://127.0.0.1:4100/mcp', token: 'a'.repeat(64) };
  const hooksUnknown = olderCodex(dir, ['features.hooks']);
  const withMcp = createCodexMcpConfig({ executable: hooksUnknown, cwd: dir, env: { PATH: '/bin' }, mcp });
  assert.ok(!withMcp.args.includes('features.hooks=false'));
  assert.ok(withMcp.args.includes('mcp_servers.personal={command="/usr/bin/false",enabled=false}'));
  for (const configured of [createCodexNoMcpConfig({ executable: olderCodex(dir, ['features.apps', 'features.plugins']), cwd: dir, env: {} }), await createCodexNoMcpConfigAsync({ executable: olderCodex(dir, ['features.apps', 'features.plugins']), cwd: dir, env: {} })]) {
    assert.ok(configured.args.includes('features.hooks=false'));
    assert.ok(!configured.args.includes('features.apps=false'));
    assert.ok(!configured.args.includes('features.plugins=false'));
  }
  // An unknown key that is not one of ours still fails closed.
  assert.throws(() => createCodexNoMcpConfig({ executable: olderCodex(dir, ['mcp_servers.personal']), cwd: dir, env: {} }), /CODEX_MCP_ISOLATION_UNSUPPORTED/);
});
test('the app server must also report apps and plugins not on in no-MCP mode', () => {
  assert.throws(() => assertCodexNoMcp({ mcp_servers: {}, features: { apps: true } }), /CODEX_MCP_ISOLATION_UNSUPPORTED/);
  assert.throws(() => assertCodexNoMcp({ mcp_servers: {}, features: { plugins: true } }), /CODEX_MCP_ISOLATION_UNSUPPORTED/);
});
