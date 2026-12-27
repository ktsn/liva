import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { livaFiles } from './liva-files.ts'

await test('selects working tree sources without following replaced directories', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'liva-workspace-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const cwd = join(root, 'repo')
  const src = join(cwd, 'src')
  mkdirSync(src, { recursive: true })
  writeFileSync(join(src, 'fade.liv'), '')
  writeFileSync(join(cwd, 'Old.vue'), '')
  execFileSync('git', ['init', '-q'], { cwd })
  execFileSync('git', ['add', '.'], { cwd })

  renameSync(join(cwd, 'Old.vue'), join(cwd, 'New.vue'))
  assert.deepEqual(livaFiles(cwd).toSorted(), ['New.vue', 'src/fade.liv'])

  const outside = join(root, 'outside')
  renameSync(src, outside)
  symlinkSync(outside, src, 'junction')

  assert.deepEqual(livaFiles(cwd), ['New.vue'])
})
