// Menu bar sign that LLM sessions are running: the tray title cycles while at
// least one session runs and settles back to ">_" at zero. With reduced motion
// it shows a static "● >_" instead of animating.
export type TrayTitle = { setTitle(title: string): void };
export type TrayActivityOptions = { intervalMs: number; richAnimations?: () => boolean };
export type TrayActivity = { setRunning(count: number): void; dispose(): void };

export const TRAY_IDLE = '>_';
export const TRAY_STATIC = '● >_';
export const TRAY_FRAMES = ['>_', '>_ ·', '>_ ··', '>_ ···'] as const;

export function createTrayActivity(tray: TrayTitle, { intervalMs, richAnimations = () => true }: TrayActivityOptions): TrayActivity {
  let timer: ReturnType<typeof setInterval> | null = null,
    frame = 0,
    title = '';
  const show = (next: string): void => {
    if (next === title) return;
    title = next;
    tray.setTitle(next);
  };
  const stop = (): void => {
    if (timer) clearInterval(timer);
    timer = null;
  };
  return {
    setRunning(count) {
      if (count <= 0) { stop(); show(TRAY_IDLE); return; }
      if (!richAnimations()) { stop(); show(TRAY_STATIC); return; }
      if (timer) return;
      frame = 0;
      title = '';
      show(TRAY_FRAMES[0]);
      timer = setInterval(() => {
        frame = (frame + 1) % TRAY_FRAMES.length;
        title = '';
        show(TRAY_FRAMES[frame]);
      }, intervalMs);
      timer.unref?.();
    },
    dispose: stop,
  };
}
