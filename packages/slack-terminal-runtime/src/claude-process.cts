import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadPtySpawn } from './owned-children.cjs';
import type { Disposable, Pty, PtyExit, PtyOptions, SpawnPty } from './types.cjs';
export function resolveClaudePath(): string {
 const candidates=[...(process.env.PATH||'').split(path.delimiter).filter(path.isAbsolute).map(dir=>path.join(dir,'claude')),path.join(os.homedir(),'.local/bin/claude'),'/opt/homebrew/bin/claude','/usr/local/bin/claude'];
 for(const candidate of candidates)try{if(path.isAbsolute(candidate)&&fs.statSync(candidate).isFile()){fs.accessSync(candidate,fs.constants.X_OK);return fs.realpathSync(candidate);}}catch{}
 throw Object.assign(Error('Claude Codeが見つかりません。Macにインストールしてログインするか、返信設定でCodexを選んでください。'),{code:'CLAUDE_UNAVAILABLE'});
}
export type ClaudeProcess = Pty & { closed: Promise<void>; readonly conversationId: string; readonly ready: boolean; readonly failed: boolean; pause(): void; resume(): void; onExit(fn: (event: PtyExit) => void): Disposable | void };
export function spawnClaudeProcess(prompt: string, options: PtyOptions, spawnPty: SpawnPty = loadPtySpawn()): ClaudeProcess {
 const endpoint=new URL(options.mcp?.endpoint||'http://invalid');
 const token=options.mcp?.token;
 if(endpoint.protocol!=='http:'||endpoint.hostname!=='127.0.0.1'||!endpoint.port||endpoint.pathname!=='/mcp'||endpoint.search||endpoint.hash||endpoint.username||endpoint.password||!token)throw Error('Claudeの返信接続を確認できません。');
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'noscratch-claude-'));fs.chmodSync(directory,0o700);const config=path.join(directory,'mcp.json');
 // A reply runs under a session id it chose, so it can be resumed after the service restarts.
 const conversation=options.conversation??{id:randomUUID(),resume:false};
 let pty: Pty | undefined,exited=false,failed=false,finish: () => void = () => {};const closed=new Promise<void>(resolve=>finish=resolve);
 const cleanup=()=>{if(exited)return;exited=true;fs.rmSync(directory,{recursive:true,force:true});finish();};
 try{
  fs.writeFileSync(config,JSON.stringify({mcpServers:{noscratch:{type:'http',url:endpoint.href,headers:{Authorization:'Bearer '+token}}}}),{mode:0o600});
  const args=[...(conversation.resume?['--resume',conversation.id]:['--session-id',conversation.id]),'--strict-mcp-config','--mcp-config',config,'--setting-sources','','--settings',JSON.stringify({disableAllHooks:true,enabledPlugins:{}}),'--disable-slash-commands','--tools','Read,Glob,Grep','--allowedTools','Read,Glob,Grep,mcp__noscratch__*',...(conversation.resume?[]:['--',prompt])];
  pty=spawnPty(options.claudePath||resolveClaudePath(),args,{name:options.name,cols:options.cols,rows:options.rows,cwd:options.cwd,env:options.env});
  pty.onExit(({exitCode})=>{failed=exitCode!==0;cleanup();});
 }catch(error){cleanup();throw error;}
 const owned=pty;
 // Claude's interactive TUI owns input, rendering and normal follow-ups. We do
 // not fake a queue by pasting into unfinished input. No reliable activity feed
 // is advertised; the existing runtime keeps unknown-busy sessions alive.
 return {closed,conversationId:conversation.id,get ready(){return !exited;},get failed(){return failed;},write(data){if(!exited)owned.write(data);},resize(cols,rows){if(!exited)owned.resize(cols,rows);},kill(){if(!exited)owned.kill();},pause(){owned.pause?.();},resume(){owned.resume?.();},onData(fn){return owned.onData(fn);},onExit(fn){if(exited){fn({exitCode:failed?1:0});return {dispose(){}};}return owned.onExit(fn);}};
}
