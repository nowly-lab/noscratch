import { execFileSync } from 'node:child_process';
import * as os from 'node:os';
export type ProcessInspector = (file: string, args: string[], options: { encoding: 'utf8'; timeout: number; maxBuffer: number; stdio: ['ignore', 'pipe', 'pipe'] }) => string;
// A running daemon is not proof that the user's Mac companion is open. Inspect
// only this user's process commands, return a boolean, and retain no process data.
export function isNoscratchRunning({ inspect = execFileSync }: { inspect?: ProcessInspector } = {}): boolean {
 try{return inspect('/bin/ps',['-U',os.userInfo().username,'-o','command='],{encoding:'utf8',timeout:1500,maxBuffer:4*1024*1024,stdio:['ignore','pipe','pipe']}).split('\n').some(line=>/^\/.*\/(?:Noscratch|Slack Terminal)\.app\/Contents\/MacOS\/(?:Noscratch|Electron)(?:\s|$)/.test(line.trim()));}catch{return false;}
}
