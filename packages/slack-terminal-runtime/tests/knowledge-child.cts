import * as path from 'node:path';
import { spawn } from 'node:child_process';
// Saves one knowledge entry from a separate Node process, so tests can race real writers.
export const saveInChild = (profile: string, text: string, sourceUrl = 'https://app.slack.com/client/T000AAA/C000'): Promise<{ code: number | null; out: string }> =>
  new Promise((resolve, reject) => {
    const program = `const {createKnowledgeStore}=require(${JSON.stringify(path.resolve(__dirname, '../src/knowledge.cjs'))});
createKnowledgeStore({profile:process.argv[1],lockTimeoutMs:15000}).save({provider:'slack',workspaceId:'T000AAA',text:process.argv[2],sourceUrl:process.argv[3],sourceTitle:'Fixture'})
.then(r=>{process.stdout.write(JSON.stringify({id:r.entry.id,created:r.created}));},e=>{process.stdout.write(String(e&&e.code));process.exitCode=1;});`;
    const child = spawn(process.execPath, ['-e', program, profile, text, sourceUrl], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString(); });
    child.on('error', reject);
    child.on('close', code => resolve({ code, out }));
  });
