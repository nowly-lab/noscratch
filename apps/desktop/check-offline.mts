// `pnpm dev:check-offline`: proves that development mode (`pnpm dev`) sends nothing off this Mac.
//
// It runs the real development loop (dev-terminal.mts: the checkout's service, Vite and Electron)
// inside macOS `sandbox-exec` with every outbound connection except loopback denied, while
// - a Node `--require` probe in every Node process (service, Electron main, compilers, Vite) records
//   its environment and every non-loopback connect or DNS lookup it attempts, and
// - Chromium writes its network log (every URL a window or the network service requests).
// The shell that starts it carries a PostHog token on purpose: the loop must drop it.
// The check passes when the service and the window come up, every Node process ran with
// NOSCRATCH_OFFLINE=1 and without the token, and neither log holds a non-loopback attempt.
//
// Run `pnpm dev` once first: Electron downloads its own binary on first use, which the sandbox denies.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { z } from 'zod';

const root = path.resolve(import.meta.dirname, '../..');
const SETTLE_MS = 20000; // longer than the 10 s release update check, so a scheduled check would show
const READY_TIMEOUT_MS = 180000;
const LEAK_TOKEN = 'phc_OfflineCheck0';
// Loopback stays allowed: the service, Vite and the renderer talk over 127.0.0.1.
const SANDBOX_PROFILE = '(version 1)(allow default)(deny network-outbound (remote ip "*:*"))(allow network-outbound (remote ip "localhost:*"))';

// Written to the check directory and loaded with NODE_OPTIONS=--require; plain CommonJS because it
// runs before any loader in every Node process the loop starts.
const PROBE = String.raw`
const fs=require('node:fs'),net=require('node:net'),dns=require('node:dns');
const out=process.env.NOSCRATCH_OFFLINE_PROBE_LOG;
const write=(entry)=>{try{fs.appendFileSync(out,JSON.stringify({pid:process.pid,...entry})+'\n');}catch{}};
// Loopback, and the unspecified address a server binds to (Vite resolves 0.0.0.0 and :: locally).
const loopback=(host)=>!host||host==='localhost'||host==='::1'||/^127\./.test(host)||/^::ffff:127\./.test(host)||host==='0.0.0.0'||/^[0:]+$/.test(host);
write({kind:'process',argv:process.argv.slice(1),offline:process.env.NOSCRATCH_OFFLINE??null,token:typeof process.env.NOSCRATCH_POSTHOG_TOKEN==='string'});
const connect=net.Socket.prototype.connect;
net.Socket.prototype.connect=function(...args){
  const first=args[0],options=Array.isArray(first)?first[0]:first;
  const target=typeof options==='object'&&options!==null?options:{port:options,host:args[1]};
  if(!target.path&&!loopback(typeof target.host==='string'?target.host:'localhost'))write({kind:'connect',host:target.host,port:target.port});
  return connect.apply(this,args);
};
for(const owner of [dns,dns.promises]){const lookup=owner.lookup;owner.lookup=function(host,...rest){if(typeof host==='string'&&!loopback(host))write({kind:'lookup',host});return lookup.call(this,host,...rest);};}
`;

const ProbeEntry = z.discriminatedUnion('kind', [
  z.object({ pid: z.number(), kind: z.literal('process'), argv: z.array(z.string()), offline: z.string().nullable(), token: z.boolean() }),
  z.object({ pid: z.number(), kind: z.enum(['connect', 'lookup']), host: z.string().optional(), port: z.union([z.number(), z.string()]).optional() }),
]);
type ProbeEntry = z.infer<typeof ProbeEntry>;
type ProbedProcess = Extract<ProbeEntry, { kind: 'process' }>;
// The loop itself inherits this check's environment; only what it starts must be offline.
const isLoop = (entry: ProbedProcess): boolean => entry.argv.some((arg) => arg.endsWith('dev-terminal.mts'));

// A line that does not parse (a torn concurrent write) is reported, never skipped silently.
function readProbe(file: string): { entries: ProbeEntry[]; unreadable: string[] } {
  const entries: ProbeEntry[] = [],
    unreadable: string[] = [];
  if (!fs.existsSync(file)) return { entries, unreadable };
  for (const line of fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
    try {
      entries.push(ProbeEntry.parse(JSON.parse(line)));
    } catch {
      unreadable.push(line);
    }
  }
  return { entries, unreadable };
}

const LOOPBACK_URL = /^(?:https?|wss?):\/\/(?:127\.\d+\.\d+\.\d+|localhost|\[::1\])(?::\d+)?(?:\/|$)/;
const LOCAL_SCHEMES = /^(?:data|blob|file|devtools|chrome|chrome-extension|about):/;
// Every URL or host:port in Chromium's net log that is not loopback or a local scheme.
function externalNetLogTargets(netLog: string): string[] {
  const found = new Set<string>();
  for (const match of netLog.matchAll(/"(?:url|original_url|host|host_port_pair|server)":"([^"]+)"/g)) {
    const value = match[1] ?? '';
    if (LOCAL_SCHEMES.test(value) || LOOPBACK_URL.test(value)) continue;
    if (/^(?:127\.\d+\.\d+\.\d+|localhost|\[::1\])(?::\d+)?$/.test(value)) continue;
    found.add(value);
  }
  return [...found].sort();
}

async function main(): Promise<number> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'noscratch-offline-check-'));
  const probe = path.join(directory, 'probe.cjs');
  const probeLog = path.join(directory, 'probe.jsonl');
  fs.writeFileSync(probe, PROBE);
  const child = spawn('/usr/bin/sandbox-exec', ['-p', SANDBOX_PROFILE, process.execPath, path.join(root, 'apps/desktop/dev-terminal.mts'), `--check-offline=${directory}`], {
    cwd: root,
    env: { ...process.env, NOSCRATCH_POSTHOG_TOKEN: LEAK_TOKEN, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require=${probe}`.trim(), NOSCRATCH_OFFLINE_PROBE_LOG: probeLog },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output: string[] = [];
  let serviceReady = false,
    windowReady = false,
    windowFailed = '';
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the service and the window did not come up in time')), READY_TIMEOUT_MS);
    const onLine = (line: string): void => {
      output.push(line);
      if (line.includes('[dev-terminal] service ready')) serviceReady = true;
      if (line.includes('"event":"terminal-ready"')) windowReady = true;
      if (line.includes('"event":"desktop-failed"')) windowFailed = line;
      if (serviceReady && windowReady) {
        clearTimeout(timer);
        resolve();
      }
      if (windowFailed) {
        clearTimeout(timer);
        reject(new Error(windowFailed));
      }
    };
    if (child.stdout) createInterface({ input: child.stdout }).on('line', onLine);
    if (child.stderr) createInterface({ input: child.stderr }).on('line', onLine);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`the development loop exited early (${String(code)})`));
    });
  });
  const exited = once(child, 'exit');
  let startError = '';
  try {
    await ready;
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
  } catch (error) {
    startError = error instanceof Error ? error.message : String(error);
  }
  child.kill('SIGINT');
  await exited;

  const { entries, unreadable } = readProbe(probeLog);
  const processes = entries.filter((entry): entry is ProbedProcess => entry.kind === 'process');
  const attempts = entries.filter((entry) => entry.kind !== 'process');
  const notOffline = processes.filter((entry) => entry.offline !== '1' && !isLoop(entry));
  const withToken = processes.filter((entry) => entry.token && !isLoop(entry));
  const probedService = processes.some((entry) => entry.argv[0]?.endsWith('apps/local-server/src/cli.cjs') && !entry.argv.includes('status') && !entry.argv.includes('stop'));
  const probedElectron = processes.some((entry) => entry.argv.some((arg) => arg.endsWith('dev-build/main.cjs')));
  // Each Electron start writes its own net log; read them all.
  const netLogs = fs.readdirSync(directory).filter((name) => /^netlog-\d+\.json$/.test(name)).map((name) => fs.readFileSync(path.join(directory, name), 'utf8'));
  const netLog = netLogs.join('\n');
  const external = externalNetLogTargets(netLog);
  const failures = [
    ...(startError ? [`start: ${startError}`] : []),
    ...(processes.length === 0 ? ['no Node process loaded the probe'] : []),
    ...(probedService ? [] : ['the service did not load the probe']),
    ...(probedElectron ? [] : ['the Electron main process did not load the probe']),
    ...unreadable.map((line) => `unreadable probe line: ${line}`),
    ...(netLog ? [] : ['Chromium wrote no network log']),
    ...notOffline.map((entry) => `process without NOSCRATCH_OFFLINE=1: ${JSON.stringify(entry)}`),
    ...withToken.map((entry) => `process still has NOSCRATCH_POSTHOG_TOKEN: ${JSON.stringify(entry)}`),
    ...attempts.map((entry) => `Node attempted a non-loopback ${entry.kind}: ${JSON.stringify(entry)}`),
    ...external.map((target) => `Chromium requested a non-loopback target: ${target}`),
  ];
  process.stdout.write(
    [
      `Noscratch offline check (logs: ${directory})`,
      `  service ready: ${String(serviceReady)}, window ready: ${String(windowReady)}, watched ${String(SETTLE_MS / 1000)} s after ready`,
      `  Node processes probed: ${String(processes.length)} (all NOSCRATCH_OFFLINE=1 and no PostHog token: ${String(notOffline.length === 0 && withToken.length === 0)})`,
      `  non-loopback attempts: Node ${String(attempts.length)}, Chromium ${String(external.length)}`,
      failures.length ? `FAILED\n${failures.map((line) => `  - ${line}`).join('\n')}` : 'PASSED: nothing left this Mac',
      '',
    ].join('\n'),
  );
  if (failures.length) process.stdout.write(`last loop output:\n${output.slice(-20).join('\n')}\n`);
  return failures.length ? 1 : 0;
}

if (process.platform !== 'darwin') {
  process.stderr.write('dev:check-offline needs macOS sandbox-exec\n');
  process.exitCode = 1;
} else process.exitCode = await main();
