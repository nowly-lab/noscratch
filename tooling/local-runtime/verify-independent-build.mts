// Build in a source tree that physically lacks the cloned browser framework.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const target=await fs.mkdtemp(path.join(os.tmpdir(),'slack-independent-build-'));
const packages=['apps/desktop','apps/browser-extension/terminal','apps/local-server','packages/slack-terminal-runtime','packages/slack-terminal-providers','tooling/local-runtime'];
try{
  // Desktop product metadata reads both the version and the brand at build time.
  for(const file of ['package.json','pnpm-lock.yaml','product-version.json','product-brand.json'])await fs.copyFile(path.join(root,file),path.join(target,file));
  for(const directory of packages)await fs.cp(path.join(root,directory),path.join(target,directory),{recursive:true,filter:file=>!['node_modules','dist','.dwarf'].includes(path.basename(file))});
  await fs.writeFile(path.join(target,'pnpm-workspace.yaml'),'packages:\n'+packages.map(p=>'  - '+p).join('\n')+'\nautoInstallPeers: false\n');
  const run=(args: string[])=>execFileSync(process.execPath,args,{cwd:target,stdio:'inherit'});
  run([path.join(root,'node_modules/pnpm/bin/pnpm.cjs'),'install','--offline','--ignore-scripts','--frozen-lockfile']);
  const installed=await fs.readdir(path.join(target,'node_modules/.pnpm'));
  if(installed.some(name=>name.startsWith('@opentabs-dev+')))throw Error('Framework package installed');
  const tsc='apps/desktop/node_modules/typescript/bin/tsc';
  run(['packages/slack-terminal-providers/build.mts']);
  run([tsc,'--project','packages/slack-terminal-providers/tsconfig.json']);
  // Checked TypeScript emits the CommonJS the desktop build copies (runtime, then desktop main/preload/terminal).
  run([tsc,'--project','packages/slack-terminal-runtime/tsconfig.json']);
  run([tsc,'--project','apps/desktop/tsconfig.node.json']);
  run(['apps/desktop/build-terminal-extension.mts']);
  run(['apps/desktop/build-terminal.mts']);
  console.log(JSON.stringify({independent:true,frameworkSources:false,frameworkPackages:false,extension:'built',desktop:'built'}));
}finally{await fs.rm(target,{recursive:true,force:true});}
