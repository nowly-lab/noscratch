import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveClaudePath } from '@slack-terminal/runtime/claude-process';
export type ClaudeDoctor =
 | { ok: false; authenticated: false; code: 'CLAUDE_UNAVAILABLE'; claudePath: null }
 | { ok: boolean; authenticated: boolean; code: 'CLAUDE_ISOLATION_UNSUPPORTED' | 'CLAUDE_LOGIN_REQUIRED' | null; claudePath: string; version: string | null };
function loggedIn(raw: string | null): boolean {
 if(raw===null)return false;
 const value: unknown = JSON.parse(raw);
 return typeof value==='object'&&value!==null&&'loggedIn' in value&&value.loggedIn===true;
}
export async function doctorClaude({ claudePath = process.env.SLACK_TERMINAL_CLAUDE_PATH }: { claudePath?: string | undefined } = {}): Promise<ClaudeDoctor> {
 let executable: string;try{executable=claudePath||resolveClaudePath();if(!path.isAbsolute(executable)||!fs.statSync(executable).isFile())throw Error();fs.accessSync(executable,fs.constants.X_OK);}catch{return {ok:false,authenticated:false,code:'CLAUDE_UNAVAILABLE',claudePath:null};}
 const inspect=async (args: string[]): Promise<string | null>=>{try{return (await promisify(execFile)(executable,args,{timeout:10000,maxBuffer:1024*1024})).stdout;}catch{return null;}};
 const [version,help,auth]=await Promise.all([inspect(['--version']),inspect(['--help']),inspect(['auth','status','--json'])]);
 let authenticated=false;try{authenticated=loggedIn(auth);}catch{}
 const isolated=!!help&&['--strict-mcp-config','--setting-sources','--settings','--tools','--allowedTools','--disable-slash-commands'].every(flag=>help.includes(flag));
 return {ok:!!version&&isolated&&authenticated,authenticated,code:!isolated?'CLAUDE_ISOLATION_UNSUPPORTED':!authenticated?'CLAUDE_LOGIN_REQUIRED':null,claudePath:executable,version:version?.trim()||null};
}
