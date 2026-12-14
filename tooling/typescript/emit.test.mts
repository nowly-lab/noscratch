import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pruneStaleEmit } from './emit.mts'

function repository(files: Record<string, string>, tracked: readonly string[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'emit-prune-'))
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
    fs.writeFileSync(path.join(root, name), content)
  }
  execFileSync('git', ['init', '-q'], { cwd: root })
  execFileSync('git', ['add', '-f', '--', ...tracked], { cwd: root })
  return root
}

test('removes only ignored, untracked emitted files whose source is gone', () => {
  const root = repository(
    {
      '.gitignore': 'src/**/*.cjs\nsrc/**/*.mjs\n',
      'src/kept.cts': 'export {}\n',
      'src/kept.cjs': 'emitted\n',
      'src/renamed.cjs': 'stale\n',
      'src/nested/gone.mjs': 'stale\n',
      'src/module.mts': 'export {}\n',
      'src/module.mjs': 'emitted\n',
      'src/tracked.cjs': 'hand-written\n',
      'lib/unignored.cjs': 'not ours\n',
      'src/node_modules/dep/index.cjs': 'dependency\n'
    },
    ['.gitignore', 'src/kept.cts', 'src/module.mts', 'src/tracked.cjs']
  )
  const removed = pruneStaleEmit(root).map((file) => path.relative(root, file)).sort()
  assert.deepEqual(removed, ['src/nested/gone.mjs', 'src/renamed.cjs'])
  for (const file of ['src/kept.cjs', 'src/module.mjs', 'src/tracked.cjs', 'lib/unignored.cjs', 'src/node_modules/dep/index.cjs'])
    assert.ok(fs.existsSync(path.join(root, file)), file)
})
