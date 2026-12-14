// Manual Computer Use acceptance: real extension/content/panel/native/encrypted
// runtime transport, isolated Chromium/profile; only provider responses and Codex
// are fake. No personal OpenTabs, Electron, account or external send is used.
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import Module, { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { installRuntime, isExtensionOriginsModule, loadRuntimeModule } from '../install.mts';
// Runtime and harness modules are loaded from the installed release at run time;
// their shapes are checked here rather than imported.
type ToolCall = { name: string; arguments?: Record<string, unknown> };
type ToolResult = { content: { type: 'text'; text: string }[] };
type FixtureProvider = {
  status(): { generation: string };
  disconnect(): Promise<void>;
  setTools(value: string[]): void;
  setHandler(fn: (call: ToolCall) => Promise<ToolResult>): void;
};
type HarnessModule = { upstream(): Promise<FixtureProvider> };
type CommandRecord = Record<string, unknown>;
type RequestResult = { ok: boolean; code?: string; value?: unknown };
type Request = (client: unknown, command: CommandRecord, principal: unknown) => Promise<RequestResult>;
type FixtureRuntime = {
  manager: { request: Request; list(): unknown[] };
  start(): Promise<{ instanceId: string }>;
  stop(): Promise<void>;
};
type PtyChild = { onData(listener: (data: string) => void): unknown };
type PtyModule = { spawn(file: string, args: string[], options: Record<string, unknown>): PtyChild };
type RuntimeModule = { createRuntime(options: Record<string, unknown>): Promise<unknown> };
type SettingsModule = { managementCredential(options: { profile: string; create: boolean }): string | null };
type ContractsModule = { Command: { safeParse(value: unknown): { success: boolean } } };
const get = (value: unknown, ...keys: string[]): unknown =>
  keys.reduce<unknown>((current, key) => (typeof current === 'object' && current !== null ? Reflect.get(current, key) : undefined), value);
const fn = (value: unknown, ...keys: string[]): boolean => typeof get(value, ...keys) === 'function';
const isHarness = (value: unknown): value is HarnessModule => fn(value, 'upstream');
const isProvider = (value: unknown): value is FixtureProvider => ['status', 'disconnect', 'setTools', 'setHandler'].every(key => fn(value, key));
const isRuntime = (value: unknown): value is FixtureRuntime => fn(value, 'manager', 'request') && fn(value, 'manager', 'list') && fn(value, 'start') && fn(value, 'stop');
const isPtyModule = (value: unknown): value is PtyModule => fn(value, 'spawn');
const isRuntimeModule = (value: unknown): value is RuntimeModule => fn(value, 'createRuntime');
const isSettingsModule = (value: unknown): value is SettingsModule => fn(value, 'managementCredential');
const isContractsModule = (value: unknown): value is ContractsModule => fn(value, 'Command', 'safeParse');
function load<T>(value: unknown, guard: (value: unknown) => value is T, name: string): T {
  if (!guard(value)) throw Error('Unsupported module: ' + name);
  return value;
}
const port = (server: http.Server | https.Server): number => {
  const address: AddressInfo | string | null = server.address();
  if (address === null || typeof address === 'string') throw Error('Server is not listening on TCP');
  return address.port;
};
const repo=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../..');
const root=path.resolve(process.argv[2] || path.join(repo,'.dwarf/task9-browser-fixture'));
const artifact=path.resolve(process.argv[3] || path.join(repo,'.dwarf/local-runtime/artifact'));
await fs.mkdir(root,{recursive:true,mode:0o700});
const previousConfig: unknown=JSON.parse(await fs.readFile(path.join(root,'config.json'),'utf8').catch(()=> 'null'));
const profile=path.join(root,'runtime-profile'),chromeProfile=path.join(root,'brave-profile');
const exists=async (p: string)=>fs.access(p).then(()=>true,()=>false);
const firstUse={browserProfileExisted:await exists(chromeProfile),runtimeProfileExisted:await exists(profile),browserIdentityExisted:await exists(path.join(profile,'browser-connections.json')),workspaceSettingsExisted:await exists(path.join(profile,'workspace-folders.json'))};
type Loader = (this: unknown, name: string, ...args: unknown[]) => unknown;
const isLoader = (value: unknown): value is Loader => typeof value === 'function';
const originalLoad: unknown = Reflect.get(Module, '_load');
if (!isLoader(originalLoad)) throw Error('Module loader unavailable');
const guardedLoad: Loader = function (name, ...args) { if (name === 'electron') throw Error('Electron forbidden in acceptance fixture'); return originalLoad.call(this, name, ...args); };
Reflect.set(Module, '_load', guardedLoad);
const receipt=await installRuntime({artifact,profile});
const runtimeRoot=path.join(receipt.release,'node_modules/@slack-terminal/runtime/src');
const require=createRequire(import.meta.url),runtimeRequire=createRequire(path.join(runtimeRoot,'runtime.cjs'));
const {createRuntime}=load(runtimeRequire('./runtime.cjs'),isRuntimeModule,'runtime');
const {managementCredential}=load(runtimeRequire('./settings.cjs'),isSettingsModule,'settings');
const {Command}=load(runtimeRequire('./contracts.cjs'),isContractsModule,'contracts');
const {upstream}=load(require(path.join(repo,'packages/slack-terminal-runtime/tests/provider-harness.cjs')),isHarness,'provider-harness');
const events: Record<string, unknown>[]=[];let runtime: FixtureRuntime | undefined,descriptor: { instanceId: string } | undefined,startPromise: Promise<{ instanceId: string }> | undefined;
const log=(entry: Record<string, unknown>)=>{events.push({at:new Date().toISOString(),...entry});void fs.writeFile(path.join(root,'events.json'),JSON.stringify(events,null,2)+'\n');};
const token=managementCredential({profile,create:true});
const gmailWorkspace='GM'+createHash('sha256').update('fixture@example.com').digest('hex').slice(0,24).toUpperCase();
const messages=[{ts:'1720000000.000001',text:'Fixture root: please suggest next steps.',user:'U000001'},{ts:'1720000001.000001',thread_ts:'1720000000.000001',text:'Fixture child: thanks for checking.',user:'U000002'}];
const fixtureCodex=fileURLToPath(new URL('./fixtures/fake-codex.mts',import.meta.url));
async function start(){
 if(startPromise)return startPromise;
 startPromise=(async()=>{
  const harnessProvider=load(await upstream(),isProvider,'provider harness');
  const provider=Object.assign(harnessProvider,{start:async()=>{},stop:()=>harnessProvider.disconnect(),registerConnection:async(identity: object)=>({...identity,generation:harnessProvider.status().generation,wsUrl:'ws://127.0.0.1:9/ws'})});
  provider.setTools(['slack__inspect_context','slack__read_thread','chatwork__inspect_context','gmail__inspect_context']);
  provider.setHandler(async({name,arguments:a})=>{
   const providerName=name.split('__')[0];log({type:'fake-provider',name,tabId:get(a,'__slackTerminal','tabId')});
   if(name==='slack__read_thread')return {content:[{type:'text',text:JSON.stringify({messages,has_more:false})}]};
   if(!name.endsWith('__inspect_context'))throw Error('No mutations in fixture');
   const value={provider:providerName,workspaceId:providerName==='slack'?'T000001':providerName==='chatwork'?'CW900000001':gmailWorkspace,accountId:providerName==='gmail'?'fixture@example.com':'U000001',conversationId:get(a,'conversationId'),threadId:get(a,'threadId'),messageId:get(a,'messageId')};
   return {content:[{type:'text',text:JSON.stringify(value)}]};
  });
  const spawnReply=(prompt: string,options: Record<string, unknown>)=>{
   log({type:'fake-codex-start',cwd:options.cwd,patterns:prompt.includes('4パターン'),provider:prompt.includes('Gmail')?'gmail':prompt.includes('Chatwork')?'chatwork':'slack'});
   const child=load(runtimeRequire('node-pty'),isPtyModule,'node-pty').spawn(path.join(receipt.release,'bin/node'),[fixtureCodex],{...options,env:{PATH:'/usr/bin:/bin',HOME:root,TERM:'xterm-256color'}});
   child.onData(data=>{if(data.includes('FIXTURE ECHO: TASK9_REOPEN_OK'))log({type:'reopened-input-output',observed:true});});return child;
  };
  const created=load(await createRuntime({profile,staticRoot:root,defaultCwd:root,spawnReply,providerFactory:()=>provider,management:{token,status:()=>descriptor}}),isRuntime,'runtime instance');
  runtime=created;
  const request=created.manager.request.bind(created.manager);
  created.manager.request=async(client,command,principal)=>{const result=await request(client,command,principal);log({type:'command',op:command.op,sessionId:command.sessionId || get(result.value,'id'),requestId:command.requestId,provider:get(command.context,'provider') || (command.context?'slack':undefined),cols:String(command.cols),rows:String(command.rows),valid:Command.safeParse(command).success,ok:result.ok,code:result.code});if(command.op==='control' && process.env.TASK9_CONTROL_DELAY_MS)await new Promise(resolve=>setTimeout(resolve,Number(process.env.TASK9_CONTROL_DELAY_MS)));return result;};
  const started=await created.start();descriptor=started;log({type:'runtime-start',pid:process.pid,instanceId:started.instanceId,electron:false,personalOpenTabs:false});return started;
 })();return startPromise;
}
const control=http.createServer(async(req,res)=>{
 try{let value: unknown;if(req.url==='/start'){value=await start();}else if(req.url==='/status'){value={started:!!descriptor,instanceId:descriptor?.instanceId,sessions:runtime?.manager.list() || [],events};}else throw Error('Unknown path');res.setHeader('content-type','application/json');res.end(JSON.stringify(value));}catch(e){res.statusCode=500;res.end(JSON.stringify({error:e instanceof Error?e.message:String(e)}));}
});
await new Promise<void>(resolve=>control.listen(previousConfig?Number(new URL(String(get(previousConfig,'controlUrl'))).port):0,'127.0.0.1',resolve));
const controlUrl='http://127.0.0.1:'+port(control);
const previousNativeName=get(previousConfig,'nativeName');
const nativeName=(typeof previousNativeName==='string'&&previousNativeName) || 'com.nowly.slack_terminal.task9_'+createHash('sha256').update(root).digest('hex').slice(0,12);
const native=fileURLToPath(new URL('./fixtures/native-host.mts',import.meta.url));
const launcher=path.join(root,'native-host');
const quote=(s: string)=>"'"+s.replaceAll("'","'\\''")+"'";
// The shell launcher (not JavaScript) carries this run's values as arguments to the checked fixture.
// The keyless extension's ID derives from its folder: load it from the fixture home's canonical
// folder and give the native host, its service and this process that same HOME so every
// allowed-origin check (extension-origins) agrees. Host manifests still go to the real browser dirs.
const realHome=process.env.HOME??'',fixtureDir=path.join(root,'home');
await fs.mkdir(fixtureDir,{recursive:true});
const fixtureHome=await fs.realpath(fixtureDir);
process.env.HOME=fixtureHome;
await fs.writeFile(launcher,'#!/bin/sh\nexport HOME='+quote(fixtureHome)+'\nexec '+[path.join(receipt.release,'bin/node'),native,path.join(runtimeRoot,'native-host.cjs'),profile,controlUrl+'/start'].map(quote).join(' ')+' "$@"\n',{mode:0o700});
const host={name:nativeName,description:'Task9 isolated fake-provider acceptance',path:launcher,type:'stdio',allowed_origins:loadRuntimeModule(receipt.release,'@slack-terminal/runtime/extension-origins',isExtensionOriginsModule).allowedExtensionOrigins(fixtureHome)};
// Unique fixture host name cannot alter the real installed native host.
// Brave on this macOS installation also resolves Chromium's Chrome host directory.
const hostPaths: string[]=[];
for(const browserPath of ['BraveSoftware/Brave-Browser','Google/Chrome']) {
 const hostDir=path.join(realHome,'Library/Application Support',browserPath,'NativeMessagingHosts');
 await fs.mkdir(hostDir,{recursive:true});const hostPath=path.join(hostDir,nativeName+'.json');
 try{await fs.writeFile(hostPath,JSON.stringify(host),{flag:'wx',mode:0o600});}catch(e){if(get(e,'code')!=='EEXIST'||JSON.stringify(JSON.parse(await fs.readFile(hostPath,'utf8')))!==JSON.stringify(host))throw e;}
 hostPaths.push(hostPath);
}
const extension=path.join(fixtureHome,'Noscratch','Noscratch-Chrome');await fs.rm(extension,{recursive:true,force:true});await fs.cp(receipt.extensionSource,extension,{recursive:true});
const background=path.join(extension,'background.js');const original=await fs.readFile(background,'utf8');if(!original.includes('com.nowly.slack_terminal'))throw Error('native host selector missing');await fs.writeFile(background,original.replaceAll('com.nowly.slack_terminal',nativeName));
await fs.mkdir(chromeProfile,{recursive:true});
const key=path.join(root,'tls.key'),cert=path.join(root,'tls.crt');
try{await fs.access(cert);}catch{execFileSync('/usr/bin/openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','2','-subj','/CN=task9-fixture'],{stdio:'ignore'});}
const pub=execFileSync('/usr/bin/openssl',['x509','-in',cert,'-pubkey','-noout']);const der=execFileSync('/usr/bin/openssl',['pkey','-pubin','-outform','DER'],{input:pub});const spki=createHash('sha256').update(der).digest('base64');
const pages: Record<string, string>={
 'app.slack.com':'<div data-channel-id="C000001"><div class="c-message_kit__message" data-message-id="1720000001.000001"><b class="c-message_kit__sender">Fixture sender</b><a class="c-timestamp" href="https://app.slack.com/archives/C000001/p1720000001000001?thread_ts=1720000000.000001">Selected child</a><div class="c-message_kit__text">Fixture child: thanks for checking.</div></div></div>',
 'www.chatwork.com':'<div class="_message" data-mid="1000000000000000001" data-rid="900000001"><p data-testid="timeline_user-name">Fixture author</p><pre>Fixture earlier message.</pre></div><div class="_message" data-mid="2154944676384604160" data-rid="900000001"><p data-testid="timeline_user-name">Fixture sender</p><pre>Fixture selected message.</pre></div>',
 'mail.google.com':'<a aria-label="Google Account: Fixture (fixture@example.com)">fixture@example.com</a><main role="main"><h2 class="hP" data-legacy-thread-id="1234567890abcdef">Fixture subject</h2><div class="adn" data-legacy-message-id="abcdef1234567890"><div class="gE"><span class="gD" email="sender@example.com" name="Fixture Sender">Fixture Sender</span></div><div class="a3s">Fixture visible email body.</div></div></main>'};
const site=https.createServer({key:await fs.readFile(key),cert:await fs.readFile(cert)},(req,res)=>{const host=req.headers.host?.split(':')[0];res.setHeader('content-type','text/html; charset=utf-8');res.end(`<!doctype html><title>Task9 FAKE ${host}</title><style>body{font:18px system-ui;background:#eff4fa;padding:28px;color:#182435}header{background:#fff;padding:16px;margin-bottom:40px}main,.c-message_kit__message,._message{padding:16px;border:1px solid #889;margin-bottom:18px}a{color:#245}</style><header><b>ISOLATED TASK9 FAKE PROVIDER — ${host}</b><p>No live account, no sending. Native runtime + actual extension. Fake deterministic Codex.</p><a href="https://app.slack.com/client/T000001/C000001">Slack</a> · <a href="https://www.chatwork.com/#!rid900000001">Chatwork</a> · <a href="https://mail.google.com/mail/u/0/#inbox/fixture">Gmail</a></header>${(host && pages[host]) || 'Unknown fixture'}`);});
await new Promise<void>(resolve=>site.listen(Number(get(previousConfig,'sitePort')) || 0,'127.0.0.1',resolve));
const maps=Object.keys(pages).map(host=>'MAP '+host+':443 127.0.0.1:'+port(site)).join(',');
const chromeArgs=['--user-data-dir='+chromeProfile,'--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-sync','--disable-features=Translate','--load-extension='+extension,'--host-resolver-rules='+maps,'--ignore-certificate-errors-spki-list='+spki,'https://app.slack.com/client/T000001/C000001'];
await fs.writeFile(path.join(root,'config.json'),JSON.stringify({root,profile,chromeProfile,browser:'Brave Chromium',extension,receipt,controlUrl,hostPaths,nativeName,chromeArgs,firstUse,controlDelayMs:Number(process.env.TASK9_CONTROL_DELAY_MS || 0),sitePort:port(site),fixtureOverrides:['unique native-host name only in copied extension','fake provider SDK responses','fake Codex PTY','isolated-browser-only DNS/SPKI for local fake pages']},null,2));
log({type:'ready',firstUse,runtimeStarted:false,artifact:receipt.artifactHash,controlDelayMs:Number(process.env.TASK9_CONTROL_DELAY_MS || 0)});
console.log(JSON.stringify({root,controlUrl,chromeArgs}));
process.on('SIGTERM',async()=>{await runtime?.stop();site.close();control.close();process.exit(0);});
