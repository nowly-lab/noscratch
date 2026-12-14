import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { findViolations, programFiles, trackedFiles } from './check.mts'

function fixture(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-guard-'))
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
    fs.writeFileSync(path.join(root, name), content)
  }
  execFileSync('git', ['init', '-q'], { cwd: root })
  execFileSync('git', ['add', '-A'], { cwd: root })
  return root
}

const strictConfig = JSON.stringify({
  compilerOptions: { strict: true, noEmit: true, module: 'nodenext', types: [] },
  include: ['src/**/*.mts']
})

test('tracked JavaScript outside the allowlist is rejected', () => {
  const root = fixture({ 'tsconfig.json': strictConfig, 'src/a.mts': 'export const a = 1\n', 'src/b.cjs': 'module.exports = 1\n', 'src/c.js': '' })
  const violations = findViolations({
    tracked: trackedFiles(root),
    allowlist: { js: ['src/c.js'], orphanTs: [] },
    programs: programFiles(root, [{ config: 'tsconfig.json', mode: 'noEmit' }])
  })
  assert.deepEqual(violations, ['tracked JavaScript not in allowlist: src/b.cjs'])
})

test('stale allowlist entries are rejected so the list only shrinks', () => {
  const root = fixture({ 'tsconfig.json': strictConfig, 'src/a.mts': 'export const a = 1\n' })
  const violations = findViolations({
    tracked: trackedFiles(root),
    allowlist: { js: ['src/gone.mjs'], orphanTs: ['src/also-gone.ts'] },
    programs: programFiles(root, [{ config: 'tsconfig.json', mode: 'noEmit' }])
  })
  assert.deepEqual(violations, [
    'allowlisted JavaScript is no longer tracked: src/gone.mjs',
    'allowlisted orphan TypeScript is no longer an orphan: src/also-gone.ts'
  ])
})

test('TypeScript outside every checked program is rejected', () => {
  const root = fixture({ 'tsconfig.json': strictConfig, 'src/a.mts': 'export const a = 1\n', 'scripts/orphan.cts': 'export {}\n' })
  const violations = findViolations({
    tracked: trackedFiles(root),
    allowlist: { js: [], orphanTs: [] },
    programs: programFiles(root, [{ config: 'tsconfig.json', mode: 'noEmit' }])
  })
  assert.deepEqual(violations, ['TypeScript outside every checked program: scripts/orphan.cts'])
})

test('build-mode projects contribute the files of their references', () => {
  const root = fixture({
    'tsconfig.json': JSON.stringify({ files: [], references: [{ path: './pkg' }] }),
    'pkg/tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, composite: true, types: [] }, include: ['src'] }),
    'pkg/src/a.ts': 'export const a = 1\n'
  })
  const violations = findViolations({
    tracked: trackedFiles(root),
    allowlist: { js: [], orphanTs: [] },
    programs: programFiles(root, [{ config: 'tsconfig.json', mode: 'build' }])
  })
  assert.deepEqual(violations, [])
})
