import { editorDefinitions, editorSaveTest } from './editor-save.ts'
import { application, expectMessage, openEditor, setPlayhead } from './editor-page.ts'
import { expect, test, type Page } from '@playwright/test'
import { readFile, writeFile } from 'node:fs/promises'
import { compileSfc } from '../../packages/vite/src/compiler.ts'

// Saving shared sources also affects pages that only read them through the dev server.
test.describe.configure({ mode: 'serial', lock: '-exclusive-' })

async function openToggleInstance(page: Page) {
  await openEditor(page, '/toggle')
  const instances = page.getByLabel('Preview instance', { exact: true })

  await instances.getByRole('button', { name: 'Notifications · toggle' }).click()
  await expect(instances.getByRole('button', { pressed: true })).toHaveCount(1)
  await expect(
    instances.getByRole('button', { name: 'Notifications · toggle', pressed: true }),
  ).toHaveText('Notifications · toggle')
}

async function openProperty(page: Page) {
  await openToggleInstance(page)
  await page.getByRole('button', { name: 'Remove selection' }).click()

  await page.getByRole('button', { name: 'Toggle track tracks' }).click()
  await page.getByLabel('Select track.background-color', { exact: true }).click()
}

async function save(page: Page) {
  await page.getByRole('button', { name: 'Save to source', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Save to source', exact: true })).toBeDisabled()
  await expectMessage(page, 'Saved')
}

test('the inspector follows the selected endpoint declaration', async ({ page }) => {
  await openEditor(page, '/interactive-button')
  await expect(page.getByRole('button', { name: 'Enable hover' })).toBeVisible()
  await page.getByRole('button', { name: 'Toggle self tracks', exact: true }).click()

  const inspector = page.getByLabel('Selection inspector', { exact: true })

  for (const { offset, layer, value } of [
    { offset: 0, layer: 'base', value: '#d9f3e8' },
    { offset: 100, layer: 'hover', value: '#b5e4d1' },
  ]) {
    await page
      .getByRole('button', { name: `self.background-color ${offset}%`, exact: true })
      .click()

    await expect(inspector.getByLabel('Editing location', { exact: true })).toHaveText(
      `Layer: ${layer}`,
    )
    await expect(inspector.getByLabel('Source value', { exact: true })).toHaveValue(value)
    await expect(inspector.getByLabel('Source value', { exact: true })).toHaveCount(1)
    await expect(inspector).not.toContainText('From')
    await expect(inspector).not.toContainText('To')
  }
})

const saveTest = editorSaveTest(
  new URL('../../playground/src/components/Toggle.vue', import.meta.url),
  2,
)

saveTest(
  'layer value previews remain isolated until save propagates through HMR',
  async ({ page, fixture }) => {
    const { file, original } = fixture

    await openProperty(page)
    const first = application(page).getByRole('switch', { name: 'Notifications', exact: true })
    const second = application(page).getByRole('switch', { name: 'Product updates', exact: true })

    await second.click()

    await expect(page.getByLabel('Source value', { exact: true })).toHaveValue('#888')
    await page.getByLabel('Source value', { exact: true }).fill('#553399')
    await page.getByRole('button', { name: 'Apply value', exact: true }).click()
    await expectMessage(page, 'Previewing')

    await expect(first).toHaveCSS('background-color', 'rgb(85, 51, 153)')
    await expect(second).toHaveCSS('background-color', 'rgb(136, 136, 136)')
    expect(await readFile(file, 'utf8')).toBe(original)

    await save(page)

    // SFC HMR remounts with its initial ON value; the base edit applies when switched OFF.
    await expect(second).toHaveAttribute('aria-checked', 'true')
    await expect(second).toHaveCSS('background-color', 'rgb(52, 178, 123)')
    await second.click()

    await expect(second).toHaveCSS('background-color', 'rgb(85, 51, 153)')
    expect(await readFile(file, 'utf8')).toBe(
      original.replace('background-color: #888', 'background-color: #553399'),
    )
  },
)

for (const expression of [
  'spring(duration: 400, bounce: 0.25)',
  'tween(duration: 400, easing: steps(count: 4, position: "jump-end"))',
]) {
  saveTest(`typed local timing round-trips ${expression}`, async ({ page, fixture }) => {
    const { file, original } = fixture

    if (expression.startsWith('tween')) {
      await openEditor(page, '/toggle')
      await expect(
        application(page).getByRole('switch', { name: 'Notifications', exact: true }),
      ).toBeVisible()

      await writeFile(
        file,
        original.replace(
          'background-color: #888',
          'background-color: #888 @tween(duration: 200, easing: steps(count: 4, position: "jump-end"))',
        ),
      )

      await expect
        .poll(() =>
          application(page).evaluate(() =>
            [...window.__LIVA_EDITOR__!.entries.values()].some(({ binding }) =>
              JSON.stringify(binding.runtime.definition).includes('jump-end'),
            ),
          ),
        )
        .toBe(true)
    }

    await openProperty(page)
    await page
      .getByLabel('Timing mode')
      .selectOption(expression.startsWith('spring') ? 'spring-duration' : 'tween')
    await page.getByLabel('Track duration').fill('400')

    if (expression.startsWith('tween')) {
      await expect(page.getByLabel('Track easing')).toHaveValue('steps(4, jump-end)')
    }

    await page.getByRole('button', { name: 'Apply timing', exact: true }).click()
    await expectMessage(page, 'Previewing')
    await save(page)

    const saved = await readFile(file, 'utf8')

    expect(saved).toContain(`background-color: #888 @${expression}`)
    expect(saved).toContain('@tween(duration: 200, easing: easeInOut)\n    track')
    expect(saved).toContain('@spring(stiffness: 300, damping: 20)\n    thumb')
  })
}

saveTest(
  'ordinary property keyframes preserve the destination and typed easing on save',
  async ({ page, fixture }) => {
    const { file } = fixture

    await openProperty(page)
    await setPlayhead(page, 100)

    await expectMessage(page, 'Previewing')
    await page.getByRole('button', { name: 'New keyframe at playhead', exact: true }).click()
    await page.getByLabel('Keyframe source value', { exact: true }).fill('purple')
    await page.getByLabel('Keyframe easing expression', { exact: true }).fill('stepStart')
    await page.getByRole('button', { name: 'Add keyframe', exact: true }).click()
    await expectMessage(page, 'Previewing')

    // Seeking already shows Previewing. With stepStart the midpoint can show the destination.
    const track = application(page).getByRole('switch', { name: 'Notifications', exact: true })

    await expect
      .poll(() =>
        track.evaluate((element) =>
          element
            .getAnimations()
            .flatMap(({ effect }) =>
              effect instanceof KeyframeEffect ? effect.getKeyframes() : [],
            ),
        ),
      )
      .toContainEqual(expect.objectContaining({ offset: 0.5, backgroundColor: 'purple' }))

    await save(page)

    const saved = await readFile(file, 'utf8')

    expect(saved).toContain('50%: purple @stepStart')
    expect(saved).toContain('100%: #888')
    expect(saved).toContain('@tween(duration: 200, easing: easeInOut)\n    track')
  },
)

saveTest(
  'added and moved keyframes remain selected for subsequent edits and deletion',
  async ({ page, fixture }) => {
    const { file } = fixture

    await openProperty(page)
    await page.getByRole('button', { name: 'New keyframe at playhead', exact: true }).click()
    await page.getByLabel('Keyframe percentage', { exact: true }).fill('33.333')
    await page.getByLabel('Keyframe source value', { exact: true }).fill('purple')
    await page.getByRole('button', { name: 'Add keyframe', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Apply keyframe', exact: true })).toBeVisible()

    await page.getByLabel('Keyframe percentage', { exact: true }).fill('60')
    await page.getByRole('button', { name: 'Apply keyframe', exact: true }).click()
    // The input already shows the proposed offset. Wait for the compiled frame to move.
    await expect(
      page.getByRole('button', { name: 'track.background-color 60%', exact: true }),
    ).toHaveClass(/selected/)
    await expect(page.getByLabel('Keyframe percentage', { exact: true })).toHaveValue('60')
    await page.getByLabel('Keyframe source value', { exact: true }).fill('orange')
    await page.getByRole('button', { name: 'Apply keyframe', exact: true }).click()
    await expectMessage(page, 'Previewing')
    await expect(page.getByLabel('Keyframe source value', { exact: true })).toHaveValue('orange')

    // The input and Previewing message can match before the new preview arrives.
    const track = application(page).getByRole('switch', { name: 'Notifications', exact: true })

    await expect
      .poll(() =>
        track.evaluate((element) =>
          element
            .getAnimations()
            .flatMap(({ effect }) =>
              effect instanceof KeyframeEffect ? effect.getKeyframes() : [],
            ),
        ),
      )
      .toContainEqual(expect.objectContaining({ offset: 0.6, backgroundColor: 'orange' }))

    await page.getByRole('button', { name: 'Delete keyframe', exact: true }).click()
    await expect(page.getByLabel('Keyframe source value', { exact: true })).toHaveCount(0)
    await save(page)

    const saved = await readFile(file, 'utf8')

    expect(saved).not.toContain('60%:')
    expect(saved).not.toContain('33.333')
    expect(saved).toContain('100%: #888')
  },
)

saveTest(
  'grouped target edits preview and save only the selected member',
  async ({ page, fixture }) => {
    const { file, original } = fixture
    const grouped = original.replace(
      'layer base {',
      'layer base {\n    @tween(duration: 100)\n    track, thumb { opacity: 1 }',
    )

    await openEditor(page, '/toggle')
    await expect(
      application(page).getByRole('switch', { name: 'Notifications', exact: true }),
    ).toBeVisible()

    await writeFile(file, grouped)

    // Wait for both switches to receive the grouped definition before selecting an instance.
    const expected = compileSfc(grouped, file.pathname, false).result.definitions[0]

    await expect.poll(() => editorDefinitions(page)).toEqual([expected, expected])

    await openToggleInstance(page)

    await page.getByRole('button', { name: 'Toggle thumb tracks', exact: true }).click()
    await page.getByLabel('Select thumb.opacity', { exact: true }).click()
    await expect(page.getByLabel('Source value', { exact: true })).toHaveValue('1')
    await page.getByLabel('Source value', { exact: true }).fill('0.6')
    await page.getByRole('button', { name: 'Apply value', exact: true }).click()
    await expectMessage(page, 'Previewing')
    const first = application(page).getByRole('switch', { name: 'Notifications', exact: true })
    await expect(first).toHaveCSS('opacity', '1')
    await expect(first.getByTestId('thumb')).toHaveCSS('opacity', '0.6')
    expect(await readFile(file, 'utf8')).toBe(grouped)
    await save(page)
    const saved = await readFile(file, 'utf8')
    expect(saved).not.toContain('track, thumb')
    expect(saved).toContain('opacity: 1')
    expect(saved).toContain('opacity: 0.6')
    expect(saved.match(/@tween\(duration: 100\)/g)).toHaveLength(2)
    await expect(first).toHaveCSS('opacity', '1')
    await expect(first.getByTestId('thumb')).toHaveCSS('opacity', '0.6')
  },
)
