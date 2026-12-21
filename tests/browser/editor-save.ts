import { application } from './editor-page.ts'
import { test, expect, type Page } from '@playwright/test'
import { readFile, writeFile } from 'node:fs/promises'
import { compileSfc } from '../../packages/vite/src/compiler.ts'

/** Read the bound definitions, excluding unsaved runtime previews. */
export function editorDefinitions(page: Page) {
  return application(page).evaluate(() =>
    [...window.__LIVA_EDITOR__!.entries.values()].map((entry) => entry.binding.definition),
  )
}

/** Restore a shared single-motion source and wait for every instance before releasing the lock. */
export function editorSaveTest(sourceFile: URL, instances: number) {
  return test.extend<{ fixture: { file: URL; original: string } }>({
    async fixture({ page, browserName }, use) {
      test.skip(browserName !== 'chromium', 'Shared source writes run once')
      const source = await readFile(sourceFile, 'utf8')

      await use({ file: sourceFile, original: source })

      await writeFile(sourceFile, source)

      const expected = compileSfc(source, sourceFile.pathname, false).result.definitions[0]

      // Keep the exclusive lock until every instance has received the restored definition.
      await expect.poll(() => editorDefinitions(page)).toEqual(Array(instances).fill(expected))
    },
  })
}
