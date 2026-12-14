// Validate persisted observations from the manual real-browser scenario.
// This is an evidence consistency check, not a substitute for running the UI.
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
// Pass the evidence folder (the historical run is docs/verification/local-runtime/first-use in nowly-lab/noscratch-internal).
if (!process.argv[2]) throw new Error('usage: verify-observed.mts <evidence folder>');
const dir=path.resolve(process.argv[2]);
// Persisted evidence is untrusted JSON: validate the structure before checking it.
type Event = { type?: unknown; valid?: unknown; observed?: unknown; electron?: unknown; personalOpenTabs?: unknown; provider?: unknown; patterns?: unknown; name?: unknown };
type Observed = {
  firstUse: Record<string, unknown>;
  controlDelayMs: unknown;
  events: Event[];
  sessions: { id?: unknown; cwd?: unknown }[];
  manuallyObserved: { screenshots: string[]; closeReopenSameSession?: unknown; fourPatternsEachProvider?: unknown };
  artifactHash?: unknown;
};
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isObjectArray = (value: unknown): value is Record<string, unknown>[] => Array.isArray(value) && value.every(isObject);
function isObserved(value: unknown): value is Observed {
  if (!isObject(value) || !isObject(value.firstUse) || !isObjectArray(value.events) || !isObjectArray(value.sessions) || !isObject(value.manuallyObserved)) return false;
  const shots = value.manuallyObserved.screenshots;
  return Array.isArray(shots) && shots.every(shot => typeof shot === 'string');
}
const parsed: unknown=JSON.parse(await fs.readFile(path.join(dir,'observed.json'),'utf8'));
if(!isObserved(parsed))throw Error('Invalid observed.json structure');
const observed=parsed;
assert.equal(Object.values(observed.firstUse).every(v=>v===false),true);
assert.equal(observed.controlDelayMs,800);
assert.equal(observed.events.filter(e=>e.type==='runtime-start').length,1);
assert.equal(observed.events.find(e=>e.type==='runtime-start')?.electron,false);
assert.equal(observed.events.find(e=>e.type==='runtime-start')?.personalOpenTabs,false);
assert.equal(observed.events.some(e=>e.type==='command' && e.valid===false),false);
assert.equal(observed.events.some(e=>e.type==='reopened-input-output' && e.observed),true);
assert.equal(observed.sessions.length,4);
assert.equal(new Set(observed.sessions.map(s=>s.id)).size,4);
assert.equal(new Set(observed.sessions.map(s=>s.cwd)).size,1);
const starts=observed.events.filter(e=>e.type==='fake-codex-start');
assert.deepEqual(starts.map(e=>e.provider),['slack','slack','chatwork','gmail']);
assert.equal(starts.every(e=>e.patterns),true);
for(const provider of ['slack','chatwork','gmail'])assert(observed.events.some(e=>e.type==='fake-provider' && e.name===provider+'__inspect_context'));
for(const shot of observed.manuallyObserved.screenshots) {
 const png=await fs.readFile(path.join(dir,shot+'.png'));
 assert.equal(png.subarray(1,4).toString(),'PNG');
 const ax=await fs.readFile(path.join(dir,shot+'.txt'),'utf8');
 assert(ax.includes('Task9 FAKE'));
 assert(!ax.includes('Invalid command'));
}
assert.equal(observed.manuallyObserved.closeReopenSameSession,true);
assert.equal(observed.manuallyObserved.fourPatternsEachProvider,true);
console.log(JSON.stringify({ok:true,artifact:observed.artifactHash,sessionCount:4,providers:['slack','chatwork','gmail'],invalidCommands:0,scope:'Persisted actual UI evidence consistency; fake providers/Codex, real extension/native/runtime'}));
