// Root strict TypeScript gate: tracked-JavaScript guard, orphan-program guard and every project typecheck.
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import ts from 'typescript'

export type Project = { readonly config: string; readonly mode: 'noEmit' | 'build' }
export type Allowlist = { readonly js: readonly string[]; readonly orphanTs: readonly string[] }

// Every retained TypeScript body must belong to one of these programs; tasks extend the list.
export const projects: readonly Project[] = [
  { config: 'tooling/tsconfig.json', mode: 'noEmit' },
  { config: 'tooling/browser-build/tsconfig.json', mode: 'build' },
  { config: 'packages/slack-terminal-providers/tsconfig.json', mode: 'noEmit' },
  { config: 'apps/browser-extension/terminal/tsconfig.json', mode: 'noEmit' },
  { config: 'apps/desktop/tsconfig.json', mode: 'noEmit' },
  { config: 'packages/slack-terminal-runtime/tsconfig.json', mode: 'noEmit' },
  { config: 'packages/slack-terminal-providers/tsconfig.tests.json', mode: 'noEmit' },
  { config: 'packages/slack-terminal-providers/tsconfig.tooling.json', mode: 'noEmit' },
  { config: 'apps/browser-extension/terminal/tsconfig.content-scripts.json', mode: 'noEmit' },
  { config: 'apps/desktop/tsconfig.node.json', mode: 'noEmit' },
  { config: 'apps/desktop/tsconfig.tooling.json', mode: 'noEmit' },
  { config: 'apps/landing/tsconfig.scripts.json', mode: 'noEmit' },
  { config: 'apps/local-server/tsconfig.json', mode: 'noEmit' },
  { config: 'tooling/local-runtime/tsconfig.json', mode: 'noEmit' },
  { config: 'tooling/local-runtime/tsconfig.tooling.json', mode: 'noEmit' },
  { config: 'apps/landing/tsconfig.json', mode: 'noEmit' }
]

const javascript = /\.(?:js|cjs|mjs|jsx)$/
const typescript = /\.(?:ts|tsx|cts|mts)$/

export function trackedFiles(root: string): string[] {
  return execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter((file) => file !== '' && fs.existsSync(path.join(root, file)))
}

function parseProject(configPath: string): ts.ParsedCommandLine {
  const read = ts.readConfigFile(configPath, ts.sys.readFile)
  if (read.error) throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, '\n'))
  return ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(configPath), undefined, configPath)
}

export function programFiles(root: string, list: readonly Project[]): Set<string> {
  const files = new Set<string>()
  const visit = (configPath: string, followReferences: boolean, seen: Set<string>): void => {
    if (seen.has(configPath)) return
    seen.add(configPath)
    const parsed = parseProject(configPath)
    // Files reached through imports are checked by the same program, so they count as covered.
    const program = ts.createProgram({ rootNames: parsed.fileNames, options: { ...parsed.options, noEmit: true }, projectReferences: parsed.projectReferences })
    for (const source of program.getSourceFiles()) files.add(path.relative(root, path.resolve(source.fileName)))
    if (followReferences) for (const reference of parsed.projectReferences ?? []) visit(ts.resolveProjectReferencePath(reference), true, seen)
  }
  for (const project of list) visit(path.join(root, project.config), project.mode === 'build', new Set())
  return files
}

export function findViolations(input: { tracked: readonly string[]; allowlist: Allowlist; programs: ReadonlySet<string> }): string[] {
  const tracked = new Set(input.tracked)
  const violations: string[] = []
  const allowedJs = new Set(input.allowlist.js)
  const allowedOrphans = new Set(input.allowlist.orphanTs)
  const owned = input.tracked.filter((file) => !file.split('/').includes('node_modules'))
  for (const file of owned) if (javascript.test(file) && !allowedJs.has(file)) violations.push(`tracked JavaScript not in allowlist: ${file}`)
  for (const file of input.allowlist.js) if (!tracked.has(file)) violations.push(`allowlisted JavaScript is no longer tracked: ${file}`)
  for (const file of input.allowlist.orphanTs)
    if (!tracked.has(file) || input.programs.has(file)) violations.push(`allowlisted orphan TypeScript is no longer an orphan: ${file}`)
  for (const file of owned)
    if (typescript.test(file) && !input.programs.has(file) && !allowedOrphans.has(file)) violations.push(`TypeScript outside every checked program: ${file}`)
  return violations
}

function typecheck(root: string, project: Project): boolean {
  const configPath = path.join(root, project.config)
  const compiler = createRequire(configPath).resolve('typescript/bin/tsc')
  const args = project.mode === 'build' ? ['--build', configPath] : ['--noEmit', '--project', configPath]
  const started = Date.now()
  const result = spawnSync(process.execPath, [compiler, ...args], { cwd: root, stdio: 'inherit' })
  console.log(`${result.status === 0 ? 'ok' : 'FAILED'} ${project.config} (${project.mode}, ${Date.now() - started} ms)`)
  return result.status === 0
}

if (import.meta.main) {
  const root = path.resolve(import.meta.dirname, '../..')
  const allowlist: Allowlist = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'js-allowlist.json'), 'utf8'))
  const violations = findViolations({ tracked: trackedFiles(root), allowlist, programs: programFiles(root, projects) })
  for (const violation of violations) console.error(violation)
  console.log(`JS allowlist: ${allowlist.js.length} files; orphan TypeScript allowlist: ${allowlist.orphanTs.length} files`)
  const only = process.argv.slice(2)
  const selected = only.length === 0 ? projects : projects.filter((project) => only.includes(project.config))
  const failed = selected.filter((project) => !typecheck(root, project))
  process.exitCode = violations.length === 0 && failed.length === 0 ? 0 : 1
}
