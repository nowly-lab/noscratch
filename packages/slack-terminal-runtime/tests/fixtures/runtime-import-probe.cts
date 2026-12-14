// Child-process probe for runtime.test: importing the runtime must not write
// settings, spawn processes or load Electron/node-pty.
import fs from 'node:fs';
import childProcess from 'node:child_process';
import { registerHooks } from 'node:module';
fs.mkdirSync = () => { throw Error('import wrote settings'); };
fs.writeFileSync = () => { throw Error('import wrote settings'); };
fs.renameSync = () => { throw Error('import wrote settings'); };
childProcess.spawn = () => { throw Error('import spawned a process'); };
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron' || specifier === 'node-pty') throw Error('import loaded host dependency');
    return nextResolve(specifier, context);
  },
});
import('../../src/runtime.cjs').catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
