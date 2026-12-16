import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
export type ProcessInspector = (file: string, args: string[], options: { encoding: 'utf8'; timeout: number; maxBuffer: number; stdio: ['ignore', 'pipe', 'pipe'] }) => string;
const installedApp=/^\/.*\/(?:Noscratch|Slack Terminal)\.app\/Contents\/MacOS\/(?:Noscratch|Electron)(?:\s|$)/;
const developmentElectron=/^\/.*?\/Electron\.app\/Contents\/MacOS\/Electron /;
// The development loop (apps/desktop/dev-terminal.mts) runs the app as the checkout's Electron with
// its dev-build main.cjs: `<…>/Electron.app/Contents/MacOS/Electron <main.cjs> [args]`. Only that exact
// main.cjs counts, so another checkout's loop or a helper process is not taken for this app.
function isDevelopmentApp(line: string, main: string): boolean {
 const match=developmentElectron.exec(line);
 if(!match)return false;
 const rest=line.slice(match[0].length);
 return rest.startsWith(main)&&(rest.length===main.length||/\s/.test(rest.charAt(main.length)));
}
// A running daemon is not proof that the user's Mac companion is open. Inspect
// only this user's process commands, return a boolean, and retain no process data.
export function isNoscratchRunning({ inspect = execFileSync, developmentMain }: { inspect?: ProcessInspector; developmentMain?: string | undefined } = {}): boolean {
 try{return inspect('/bin/ps',['-U',os.userInfo().username,'-o','command='],{encoding:'utf8',timeout:1500,maxBuffer:4*1024*1024,stdio:['ignore','pipe','pipe']}).split('\n').some(raw=>{const line=raw.trim();return installedApp.test(line)||Boolean(developmentMain&&isDevelopmentApp(line,developmentMain));});}catch{return false;}
}
// The dev loop passes its Electron main.cjs (dev-service.mts devServiceEnv). Same development
// condition as installed-versions.cts: offline, not installed, no installed service record.
export function developmentAppMain(profile: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
 if(env.NOSCRATCH_OFFLINE!=='1'||env.SLACK_TERMINAL_INSTALLED==='1'||fs.existsSync(path.join(profile,'service-install.json')))return undefined;
 const main=env.NOSCRATCH_DEV_APP_MAIN;
 return main&&path.isAbsolute(main)?main:undefined;
}
