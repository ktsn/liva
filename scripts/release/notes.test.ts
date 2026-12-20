import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateTitle } from './notes.ts'

await test('requires both a breaking marker and migration guidance', () => {
  const migration = 'BREAKING CHANGE: Replace v-motion with v-liva.'
  validateTitle('feat(vue)!: rename directive', migration)
  validateTitle('fix: preserve animation speed', '')
  assert.throws(() => validateTitle('feat(vue)!: rename directive', ''))
  assert.throws(() => validateTitle('feat: rename directive', migration))
  assert.throws(() => validateTitle('feat!: rename directive', migration + '\n' + migration))
  assert.throws(() => validateTitle('feat!: rename directive', 'BREAKING CHANGE:   '))
  for (const title of [
    'update plugin',
    'feat: Update plugin',
    'feat: update plugin.',
    'feat(VUE): change plugin',
  ]) {
    assert.throws(() => validateTitle(title, ''))
  }
})
