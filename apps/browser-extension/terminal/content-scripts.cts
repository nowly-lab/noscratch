// Compiles the classic content scripts into import-free IIFEs. The manifest
// order below is load-bearing: each script's global is consumed by the scripts
// injected after it into the same isolated world.
import { build, buildSync, type BuildOptions } from 'esbuild';
import { writeFile } from 'node:fs/promises';
import * as path from 'node:path';

export const contentScriptFiles = ['content.js', 'slack-context.js', 'chatwork-context.js', 'gmail-context.js', 'x-context.js', 'teams-context.js', 'reply-preparation.js', 'inline-panels.js'] as const;
export type ContentScriptFile = (typeof contentScriptFiles)[number];

export const contentScriptManifest = [
  { matches: ['https://app.slack.com/client/*'], js: ['slack-context.js', 'reply-preparation.js', 'inline-panels.js', 'content.js'], run_at: 'document_idle' },
  { matches: ['https://www.chatwork.com/*', 'https://chatwork.com/*'], js: ['chatwork-context.js', 'reply-preparation.js', 'inline-panels.js', 'content.js'], run_at: 'document_idle' },
  { matches: ['https://mail.google.com/mail/*'], js: ['gmail-context.js', 'reply-preparation.js', 'inline-panels.js', 'content.js'], run_at: 'document_idle' },
  { matches: ['https://x.com/*'], js: ['x-context.js', 'reply-preparation.js', 'inline-panels.js', 'content.js'], run_at: 'document_idle' },
  { matches: ['https://teams.live.com/*'], js: ['teams-context.js', 'reply-preparation.js', 'inline-panels.js', 'content.js'], run_at: 'document_idle' },
] as const satisfies readonly { matches: readonly string[]; js: readonly ContentScriptFile[]; run_at: 'document_idle' }[];

function options(file: ContentScriptFile): BuildOptions {
  return {
    entryPoints: [path.join(__dirname, file.replace(/\.js$/, '.ts'))],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    charset: 'utf8',
    legalComments: 'none',
    logLevel: 'silent',
  };
}

function assertImportFree(file: ContentScriptFile, code: string): string {
  if (/^\s*(?:import|export)\b/m.test(code) || /\bimport\s*\(/.test(code)) throw new Error(`${file} must compile to an import-free classic script`);
  return code;
}

/** Returns the compiled classic script, as injected by the manifest. */
export function contentScriptSource(file: ContentScriptFile): string {
  const result = buildSync({ ...options(file), write: false });
  const [output] = result.outputFiles;
  if (!output || result.outputFiles.length !== 1) throw new Error(`${file} did not compile to exactly one script`);
  return assertImportFree(file, output.text);
}

/** Writes every content script to `outDir` under its manifest filename. */
export async function writeContentScripts(outDir: string): Promise<void> {
  for (const file of contentScriptFiles) {
    const outfile = path.join(outDir, file);
    const result = await build({ ...options(file), outfile, write: false });
    const [output] = result.outputFiles;
    if (!output || result.outputFiles.length !== 1) throw new Error(`${file} did not compile to exactly one script`);
    assertImportFree(file, output.text);
    await writeFile(outfile, output.text);
  }
}
