// Pinned xterm 5.5 adapter: preserve application wheel reporting while letting
// ordinary left-drag select terminal text, even while Codex enables mouse mode.
export interface PointerGesture { button: number }
export interface KeyGesture { metaKey: boolean; ctrlKey: boolean; key: string; code?: string; altKey?: boolean; shiftKey?: boolean }
// macOS switches the input source with Ctrl+Space (Shift reverses). xterm would
// turn it into NUL and cancel the event, so the OS never sees the shortcut.
export function isImeSwitchKey(event: KeyGesture): boolean {
  return event.ctrlKey && !event.metaKey && !event.altKey && (event.code === 'Space' || event.key === ' ');
}
interface SelectionService {
  shouldForceSelection?: (this: SelectionService, event: PointerGesture) => boolean;
}
/** The pinned xterm 5.5 surface, including its private selection service. */
export interface SelectableTerminal {
  _core?: { _selectionService?: SelectionService };
  attachCustomKeyEventHandler(handler: (event: KeyGesture) => boolean): void;
  hasSelection(): boolean;
}
export interface Disposable { dispose(): void }
export function installSelection(terminal: SelectableTerminal): Disposable {
  const selection = terminal._core?._selectionService;
  const original = selection?.shouldForceSelection;
  if (!selection || !original) throw Error('Unsupported xterm selection contract');
  selection.shouldForceSelection = function(event) {
    return event.button === 0 || original.call(this, event);
  };
  terminal.attachCustomKeyEventHandler(event => {
    if (isImeSwitchKey(event)) return false;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'c' && terminal.hasSelection()) return false;
    return true;
  });
  return { dispose() { selection.shouldForceSelection = original; } };
}
type ActivityEvent = 'pointerdown' | 'wheel' | 'copy' | 'keydown';
export interface ActivityElement {
  addEventListener(type: ActivityEvent, listener: (event: KeyGesture) => void, options?: { passive: boolean }): void;
  removeEventListener(type: ActivityEvent, listener: (event: KeyGesture) => void): void;
}
export function installActivity(terminal: { getSelection(): string }, element: ActivityElement, notify: () => void): Disposable {
  const selected = (): void => { if (terminal.getSelection()) notify(); };
  const key = (event: KeyGesture): void => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'c') selected();
  };
  // Selection changes can also come from output trimming. Only user gestures
  // extend the lifetime; repaint/selection bookkeeping does not.
  element.addEventListener('pointerdown', notify);
  element.addEventListener('wheel', notify, {passive:true});
  element.addEventListener('copy', selected);
  element.addEventListener('keydown', key);
  return {dispose(){
    element.removeEventListener('pointerdown', notify);
    element.removeEventListener('wheel', notify);
    element.removeEventListener('copy', selected);
    element.removeEventListener('keydown', key);
  }};
}
type TimerHandle = ReturnType<typeof setTimeout>;
export interface InteractionClock {
  now?: () => number;
  setTimeout?: (callback: () => void, ms: number) => TimerHandle;
  clearTimeout?: (handle: TimerHandle) => void;
}
export interface InteractionLimiter { notify(): void; dispose(): void }
// One limiter is shared by every gesture source belonging to a pane. A trailing
// notification exists only because a real gesture occurred, never as keepalive.
export function createInteractionLimiter(notify: () => void, clock: InteractionClock = {}): InteractionLimiter {
  const now = clock.now || Date.now;
  const later: (callback: () => void, ms: number) => TimerHandle = clock.setTimeout || setTimeout;
  const cancel: (handle: TimerHandle) => void = clock.clearTimeout || clearTimeout;
  let last = -Infinity, timer: TimerHandle | undefined, disposed = false;
  function emit(): void { timer = undefined; if (!disposed) { last = now(); notify(); } }
  return {
    notify() {
      if (disposed) return;
      const remaining = 5000 - (now() - last);
      if (remaining <= 0) { if (timer !== undefined) cancel(timer); emit(); }
      else if (timer === undefined) timer = later(emit, remaining);
    },
    dispose() { disposed = true; if (timer !== undefined) cancel(timer); timer = undefined; }
  };
}
