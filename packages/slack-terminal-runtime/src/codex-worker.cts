// One worker owns one Codex thread. IPC requests never touch the user's input line.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as readline from 'node:readline';
// Structured model output is untrusted JSON; fields are checked at use.
const prop = (value: unknown, key: string): unknown =>
 typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
let thread: string | null = null, running = false, child: ChildProcessWithoutNullStreams | null = null;
const queue: string[] = [];
const input = readline.createInterface({input:process.stdin,output:process.stdout,terminal:true,prompt:'追加指示 > '});
function enqueue(text: unknown) { if (typeof text !== 'string' || !text.trim()) return; queue.push(text); void next(); }
input.on('line', enqueue);
process.on('message', (m: unknown) => { if(prop(m,'type')==='prompt') enqueue(prop(m,'text')); });
function stop() { child?.kill('SIGTERM'); process.exit(0); }
process.on('SIGTERM',stop); input.on('SIGINT',()=>{ if(child) child.kill('SIGTERM'); else stop(); });
async function next() {
 if(running || !queue.length) return;
 running=true; const prompt=queue.shift();
 process.send?.({type:"outcome",ok:true});
 process.stdout.write('\r\nCodex · 返信案を作成しています…\r\n');
 const args=['exec','--sandbox','read-only','--skip-git-repo-check','--json'];
 if(thread) args.push('resume',thread,'--json','--skip-git-repo-check','-'); else args.push('-');
 const env={...process.env}; delete env.ELECTRON_RUN_AS_NODE;
 const owned=spawn('codex',args,{cwd:process.cwd(),env,stdio:['pipe','pipe','pipe']});
 child=owned;
 const lines=readline.createInterface({input:owned.stdout});
 lines.on('line',line=>{
  try { const event: unknown=JSON.parse(line);
   if (event === null) throw TypeError('Invalid event');
   const type=prop(event,'type'), threadId=prop(event,'thread_id'), item=prop(event,'item');
   if(type==='thread.started' && typeof threadId==='string') {thread=threadId;process.send?.({type:'thread',id:thread});}
   if(type==='item.completed' && prop(item,'type')==='agent_message') process.stdout.write('\r\n'+String(prop(item,'text')).replace(/\n/g,'\r\n')+'\r\n');
   if(type==='error') process.stdout.write('\r\n'+String(prop(event,'message') || 'Codex error')+'\r\n');
  } catch { /* Only structured model output is rendered. */ }
 });
 owned.stderr.on('data',(data: Buffer)=>process.stdout.write(data));
 owned.on('error',e=>process.stdout.write(`\r\nCodex起動エラー: ${e.message}\r\n`));
 owned.stdin.on('error',()=>{});owned.stdin.end(prompt);
 const code=await new Promise<number | null>(resolve=>owned.once('close',resolve));
 process.send?.({type:'outcome',ok:code===0 || queue.length>0});
 child=null;running=false;input.prompt(true);void next();
}
process.send?.({type:'ready'});
input.prompt();
