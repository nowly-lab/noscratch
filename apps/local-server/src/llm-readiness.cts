import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { readPrivate } from '@slack-terminal/runtime/descriptor';
import type { Llm, LlmReadiness } from '@slack-terminal/runtime/types';
import { isNoscratchRunning, developmentAppMain } from './app-presence.cjs';
import { doctorClaude } from './llm-doctor.cjs';
import { doctor } from './cli.cjs';
export type LlmPathOptions = { profile?: string | undefined; llm: string; executable?: string | undefined; searchPath?: string; home?: string };
export type LlmReadinessOptions = { profile: string; llm: Llm; claudePath?: string | undefined; codexPath?: string | undefined; searchPath?: string; home?: string; appRunning?: () => boolean | Promise<boolean> };
const isLlm = (value: string): value is Llm => value === 'claude' || value === 'codex';
function savedPath(raw: string, llm: Llm): unknown {
 const value: unknown = JSON.parse(raw);
 if(typeof value!=='object'||value===null)return undefined;
 return Reflect.get(value,llm+'Path');
}
function errorCode(error: unknown): string | undefined {
 return typeof error==='object'&&error!==null&&'code' in error&&typeof error.code==='string'?error.code:undefined;
}
export function resolveLlmPath({profile,llm,executable,searchPath=process.env.PATH||'',home=os.homedir()}: LlmPathOptions): string {
 if(!isLlm(llm))throw Error('INVALID_LLM');
 const raw=profile?readPrivate(path.join(profile,'service-install.json')):null;
 const saved=raw?savedPath(raw,llm):null;
 const candidates: unknown[]=executable?[executable]:[saved,...searchPath.split(path.delimiter).filter(dir=>path.isAbsolute(dir)).map(dir=>path.join(dir,llm)),path.join(home,'.local/bin',llm),'/opt/homebrew/bin/'+llm,'/usr/local/bin/'+llm];
 for(const file of candidates)try{if(typeof file!=='string'||!path.isAbsolute(file)||!fs.statSync(file).isFile())continue;fs.accessSync(file,fs.constants.X_OK);return file;}catch{}
 throw Object.assign(Error(llm==='claude'?'Claude Codeをインストールしてログインしてください。':'Codexをインストールしてログインしてください。'),{code:llm==='claude'?'CLAUDE_UNAVAILABLE':'CODEX_UNAVAILABLE'});
}
export async function checkLlmReadiness(options: LlmReadinessOptions): Promise<LlmReadiness> {
 const {llm}=options;
 if(!await (options.appRunning||(()=>isNoscratchRunning({developmentMain:developmentAppMain(options.profile)})))())return {llm,state:'app_required',code:'APP_REQUIRED'};
 let executable: string;
 try{executable=resolveLlmPath({...options,executable:llm==='claude'?options.claudePath:options.codexPath});}catch(error){return {llm,state:'install_required',code:errorCode(error)||'LLM_UNAVAILABLE'};}
 const value: { ok: boolean; authenticated: boolean; code?: string | null }=llm==='claude'?await doctorClaude({claudePath:executable}):await doctor({profile:options.profile,codexPath:executable});
 return {llm,state:value.ok?'ready':!value.authenticated?'login_required':'update_required',code:value.ok?null:!value.authenticated?(llm==='claude'?'CLAUDE_LOGIN_REQUIRED':'CODEX_LOGIN_REQUIRED'):(value.code||'LLM_UPDATE_REQUIRED')};
}
