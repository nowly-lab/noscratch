import type { Activity } from './types.cjs';
export type ActivityState = { lastActivity: number; turns: number; tools: number; tracked: boolean };
export type IdleState = 'unknown' | 'busy' | 'idle' | 'active';
export const IDLE_MS = 3_600_000;
export const SWEEP_MS = 10_000;
const activities = new Set<string>(['input', 'interaction', 'turn-start', 'turn-end', 'tool-start', 'tool-end']);
export function createActivity(atMs: number, tracked = true): ActivityState {
  return { lastActivity: atMs, turns: 0, tools: 0, tracked };
}
export function recordActivity(state: ActivityState, activity: Activity | string, atMs: number): void {
  if (!activities.has(activity) || !Number.isFinite(atMs)) throw Error('Invalid activity');
  state.lastActivity = Math.max(state.lastActivity, atMs);
  if (activity === 'turn-start') { state.tracked = true; state.turns++; }
  if (activity === 'turn-end') { state.tracked = true; state.turns = Math.max(0, state.turns - 1); }
  if (activity === 'tool-start') state.tools++;
  if (activity === 'tool-end') state.tools = Math.max(0, state.tools - 1);
}
export function idleState(state: ActivityState, atMs: number): IdleState {
  if (!state.tracked) return 'unknown';
  if (state.turns || state.tools) return 'busy';
  return Math.max(0, atMs - state.lastActivity) >= IDLE_MS ? 'idle' : 'active';
}
