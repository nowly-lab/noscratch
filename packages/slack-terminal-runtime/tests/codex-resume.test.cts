import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as codexConfig from '../src/codex-config.cjs';
import { spawnCodexProcess } from '../src/codex-process.cjs';
import type { Pty } from '../src/types.cjs';

const THREAD = '01a27dd5-d9bc-7433-abc8-daa77bbf2c2b';
// A stand-in codex CLI: `app-server --listen unix://…` answers the private protocol,
// `queue …` records its arguments. FAKE_THREAD_STARTED makes it announce a new thread.
const fakeCodex = (dir: string): string => {
  const file = path.join(dir, 'codex');
  fs.writeFileSync(file, `#!${process.execPath}
const fs=require('node:fs'),http=require('node:http');
const args=process.argv.slice(2),started=Date.now();
if(args.includes('queue')){fs.writeFileSync(${JSON.stringify(path.join(dir, 'queue.json'))},JSON.stringify(args));process.exit(0);}
fs.writeFileSync(${JSON.stringify(path.join(dir, 'server.json'))},JSON.stringify(args));
const listen=args[args.indexOf('--listen')+1].replace('unix://','');
const {WebSocketServer}=require(${JSON.stringify(require.resolve('ws'))});
const server=http.createServer();const wss=new WebSocketServer({server});
wss.on('connection',ws=>ws.on('message',raw=>{const m=JSON.parse(String(raw));
 if(m.method==='initialized'){if(process.env.FAKE_THREAD_STARTED)ws.send(JSON.stringify({method:'thread/started',params:{thread:{id:process.env.FAKE_THREAD_STARTED,ephemeral:false,cwd:process.env.FAKE_CWD}}}));return;}
 const result=m.method==='config/read'?{config:{}}:m.method==='thread/loaded/list'?{data:process.env.FAKE_LOADED&&Date.now()-started>=Number(process.env.FAKE_LOADED_AFTER_MS||0)?[process.env.FAKE_LOADED]:[],nextCursor:null}:{};
 ws.send(JSON.stringify({id:m.id,result}));}));
server.listen(listen);process.on('SIGTERM',()=>process.exit(0));
`, { mode: 0o755 });
  return file;
};
const setup = (t: TestContext, env: Record<string, string>) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-resume-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configured = () => ({ args: [], env: { ...process.env, FAKE_CWD: dir, ...env } });
  // A resumed reply must not block the service: it uses only the asynchronous check.
  const blocking = t.mock.method(codexConfig, 'createCodexMcpConfig', configured);
  const background = t.mock.method(codexConfig, 'createCodexMcpConfigAsync', async () => configured());
  t.mock.method(codexConfig, 'assertCodexMcpIsolation', () => {});
  let launched: string[] = [];
  const child: Pty = { write() {}, resize() {}, kill() {}, onData() { return { dispose() {} }; }, onExit() { return { dispose() {} }; } };
  return { dir, codexPath: fakeCodex(dir), blocking: () => blocking.mock.callCount(), background: () => background.mock.callCount(), launched: () => launched, spawn: (_file: string, args: string[]) => { launched = args; return child; } };
};
const until = async (check: () => boolean) => { for (let i = 0; i < 200 && !check(); i++) await new Promise(r => setTimeout(r, 25)); assert.ok(check()); };

test('a resumed Codex reply opens the same thread with codex resume and accepts queued requests once loaded', async t => {
  const fixture = setup(t, { FAKE_LOADED: THREAD });
  const codex = spawnCodexProcess('', { codexPath: fixture.codexPath, cwd: fixture.dir, env: {}, cols: 80, rows: 24, name: 'xterm', conversation: { id: THREAD, resume: true } }, fixture.spawn);
  t.after(() => codex.kill());
  assert.equal(codex.conversationId, THREAD);
  await until(() => fixture.launched().length > 0);
  const args = fixture.launched();
  assert.equal(args[0], 'resume');
  assert.equal(args.at(-1), THREAD);
  assert.equal(args[args.indexOf('-C') + 1], fixture.dir);
  assert(args.includes('--remote'));
  // codex resume --remote refuses permission flags; the app server carries the same policy instead.
  assert(!args.includes('--sandbox') && !args.includes('--ask-for-approval'));
  const server: string[] = JSON.parse(fs.readFileSync(path.join(fixture.dir, 'server.json'), 'utf8'));
  assert.deepEqual(server.slice(0, server.indexOf('app-server')), ['-c', 'sandbox_mode="danger-full-access"', '-c', 'approval_policy="never"']);
  await codex.enqueue('もう少し短く');
  const queued: string[] = JSON.parse(fs.readFileSync(path.join(fixture.dir, 'queue.json'), 'utf8'));
  assert.equal(queued[queued.indexOf('--thread') + 1], THREAD);
});

test('a new Codex reply learns its thread from thread/started and still starts with its prompt', async t => {
  const fixture = setup(t, { FAKE_THREAD_STARTED: THREAD });
  const codex = spawnCodexProcess('fixture prompt', { codexPath: fixture.codexPath, cwd: fixture.dir, env: {}, cols: 80, rows: 24, name: 'xterm' }, fixture.spawn);
  t.after(() => codex.kill());
  assert.equal(codex.conversationId, undefined);
  await until(() => codex.conversationId === THREAD && fixture.launched().length > 0);
  assert.equal(fixture.launched().at(-1), 'fixture prompt');
  assert(!fixture.launched().includes('resume'));
  assert(fixture.launched().includes('--sandbox'));
  const server: string[] = JSON.parse(fs.readFileSync(path.join(fixture.dir, 'server.json'), 'utf8'));
  assert.equal(server[0], 'app-server');
});

test('a resumed Codex reply with nothing to do is not busy, and a thread that loads late is still found', async t => {
  const fixture = setup(t, { FAKE_LOADED_AFTER_MS: '1500', FAKE_LOADED: THREAD });
  const codex = spawnCodexProcess('', { codexPath: fixture.codexPath, cwd: fixture.dir, env: {}, cols: 80, rows: 24, name: 'xterm', conversation: { id: THREAD, resume: true } }, fixture.spawn);
  t.after(() => codex.kill());
  const activity: string[] = [];
  codex.onActivity(event => activity.push(event.type));
  assert.deepEqual(activity, [], 'no placeholder turn without a prompt');
  assert.equal(fixture.blocking(), 0, 'no synchronous CLI check while resuming');
  assert.equal(fixture.background(), 1);
  await codex.enqueue('続けて');
  const queued: string[] = JSON.parse(fs.readFileSync(path.join(fixture.dir, 'queue.json'), 'utf8'));
  assert.equal(queued[queued.indexOf('--thread') + 1], THREAD);
});

test('a resumed Codex reply stopped while its MCP check runs never starts an app server', async t => {
  const fixture = setup(t, {});
  let finish: () => void = () => {};
  const checked = new Promise<void>(resolve => { finish = resolve; });
  t.mock.method(codexConfig, 'createCodexMcpConfigAsync', async () => { await checked; return { args: [], env: { ...process.env } }; });
  const codex = spawnCodexProcess('', { codexPath: fixture.codexPath, cwd: fixture.dir, env: {}, cols: 80, rows: 24, name: 'xterm', conversation: { id: THREAD, resume: true } }, fixture.spawn);
  codex.kill();
  finish();
  await codex.closed;
  // The fake app server records its arguments as soon as it runs.
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal(fs.existsSync(path.join(fixture.dir, 'server.json')), false);
});
