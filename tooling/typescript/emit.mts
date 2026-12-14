// In-place emit for packages whose checked .cts/.mts sources compile to gitignored .cjs/.mjs
// next to them. Before compiling, it removes emitted files whose source no longer exists, so a
// renamed or deleted source cannot leave a stale runnable file for test globs or packagers.
// Only untracked, git-ignored .cjs/.mjs files without a sibling .cts/.mts are removed.
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

const emitted: Readonly<Record<string, string>> = { '.cjs': '.cts', '.mjs': '.mts' }
const skipped = new Set(['node_modules', '.git', '.dwarf', 'dist'])

function candidates(directory: string): string[] {
  const found: string[] = []
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      if (!skipped.has(entry.name)) found.push(...candidates(file))
    } else if (entry.isFile()) {
      const source = emitted[path.extname(entry.name)]
      if (source !== undefined && !fs.existsSync(file.slice(0, -path.extname(file).length) + source)) found.push(file)
    }
  }
  return found
}

function gitPaths(directory: string, args: readonly string[], files: readonly string[]): Set<string> {
  if (files.length === 0) return new Set()
  const stdin = args[0] === 'check-ignore'
  const result = spawnSync('git', stdin ? [...args, '--stdin', '-z'] : [...args, '-z', '--', ...files], {
    cwd: directory,
    encoding: 'utf8',
    input: stdin ? files.join('\0') : undefined
  })
  // check-ignore exits 1 when nothing matches; ls-files exits 0. Anything else is a real failure.
  if (result.status !== 0 && result.status !== 1) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
  return new Set(result.stdout.split('\0').filter((file) => file !== '').map((file) => path.resolve(directory, file)))
}

export function pruneStaleEmit(directory: string): string[] {
  const stale = candidates(directory)
  const tracked = gitPaths(directory, ['ls-files'], stale)
  const ignored = gitPaths(directory, ['check-ignore', '--no-index'], stale)
  const removed = stale.filter((file) => !tracked.has(file) && ignored.has(file))
  for (const file of removed) fs.rmSync(file)
  return removed
}

export function emit(project: string): number {
  const config = path.resolve(project)
  const directory = path.dirname(config)
  for (const file of pruneStaleEmit(directory)) console.log(`removed stale emitted file ${path.relative(process.cwd(), file)}`)
  const compiler = createRequire(config).resolve('typescript/bin/tsc')
  return spawnSync(process.execPath, [compiler, '-p', config], { stdio: 'inherit' }).status ?? 1
}

if (import.meta.main) {
  const projects = process.argv.slice(2)
  if (projects.length === 0) throw new Error('usage: emit.mts <tsconfig.json>...')
  execFileSync('git', ['rev-parse', '--show-toplevel'], { stdio: 'ignore' })
  process.exitCode = projects.reduce((status, project) => (status === 0 ? emit(project) : status), 0)
}
