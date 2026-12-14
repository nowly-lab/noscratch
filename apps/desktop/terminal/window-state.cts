// Remembers the Mac app window's position and size in the profile directory.
// A saved window that no longer lands on a display (an unplugged monitor) or
// an unreadable file falls back to the default size, centered by Electron.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';

export type Rect = { x: number; y: number; width: number; height: number };
export type WindowState = { x?: number; y?: number; width: number; height: number };
export const DEFAULT_WINDOW_STATE: WindowState = { width: 1180, height: 760 };
export const MIN_WINDOW_SIZE = { width: 760, height: 480 } as const;
// The part of the window that must stay on some display to count as visible.
const VISIBLE = { width: 120, height: 40 } as const;
const Saved = z.strictObject({ x: z.number().int(), y: z.number().int(), width: z.number().int().positive(), height: z.number().int().positive() });
const file = (profile: string): string => path.join(profile, 'window-state.json');

function visible(bounds: Rect, area: Rect): boolean {
  const width = Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x);
  // The title bar (top of the window) must be reachable to move it back.
  const height = Math.min(bounds.y + VISIBLE.height, area.y + area.height) - Math.max(bounds.y, area.y);
  return width >= VISIBLE.width && height >= VISIBLE.height;
}
export function loadWindowState(profile: string, workAreas: Rect[]): WindowState {
  let raw: string;
  try { raw = fs.readFileSync(file(profile), 'utf8'); } catch { return { ...DEFAULT_WINDOW_STATE }; }
  let parsed: z.infer<typeof Saved>;
  try { parsed = Saved.parse(JSON.parse(raw)); } catch { return { ...DEFAULT_WINDOW_STATE }; }
  const bounds = {
    x: parsed.x, y: parsed.y,
    width: Math.max(parsed.width, MIN_WINDOW_SIZE.width),
    height: Math.max(parsed.height, MIN_WINDOW_SIZE.height),
  };
  return workAreas.some(area => visible(bounds, area)) ? bounds : { ...DEFAULT_WINDOW_STATE };
}
export function saveWindowState(profile: string, bounds: Rect): void {
  const value = Saved.parse({ x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height) });
  const target = file(profile), temporary = target + '.' + process.pid + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(temporary, target);
}
