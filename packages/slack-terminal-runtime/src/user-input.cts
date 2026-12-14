import type { Disposable } from "./types.cjs";
type UserInputCore = { onUserInput?: (listener: () => void) => Disposable };
export type UserDataTerminal = {
  onData(listener: (data: string) => void): Disposable;
  // Pinned xterm 5.5 private core; absent from the public Terminal typing.
  _core?: { coreService?: UserInputCore };
};
// xterm 5.5 emits both protocol replies and human input through onData.
// This narrowly isolated adapter uses its pinned core user-input signal, also
// emitted by asynchronous IME and paste. Upgrade only with the contract test.
export function onUserData(terminal: UserDataTerminal, listener: (data: string) => void): Disposable {
  const core = terminal._core?.coreService;
  if (!core?.onUserInput) throw Error("Unsupported xterm user-input contract");
  let userInput = false;
  const intent = core.onUserInput(() => {
    userInput = true;
  });
  const data = terminal.onData((value) => {
    const send = userInput;
    userInput = false;
    if (send) listener(value);
  });
  return {
    dispose() {
      intent.dispose();
      data.dispose();
    },
  };
}
