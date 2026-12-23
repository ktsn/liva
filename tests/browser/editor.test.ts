import { editorDefinitions, editorSaveTest } from './editor-save.ts'
import {
  chooseDeclaration,
  chooseLifecycle,
  application,
  expectMessage,
  openEditor,
  openLifecycleEditor,
  setPlayhead,
} from './editor-page.ts'
import { test, expect, type Page } from '@playwright/test'
import { cp, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createServer } from 'vite-plus'
import { compileSfc } from '../../packages/vite/src/compiler.ts'
import { configurePlayground } from '../../playground/vite.config.ts'

const base = 'http://127.0.0.1:4180'
const file = new URL('../../playground/tests/EditorToggle.vue', import.meta.url)
const playbackStart = Date.UTC(2026, 0, 1)

async function installPlaybackClock(page: Page) {
  // Let page setup use running timers and leave more time to pause than the test can run.
  await page.clock.install({ time: playbackStart - 60_000 })
}

async function open(page: Page, fixture = false, origin = base) {
  await openEditor(page, fixture ? '/tests/editor.html' : '/tests/pulse-toggle.html', origin)

  await expect(page.getByLabel('Playhead')).toBeVisible()
  await chooseDeclaration(page, fixture ? 'selection' : 'toggle')
}

async function restoreEditorToggle(page: Page, source: string) {
  await writeFile(file, source)

  const expected = compileSfc(source, file.pathname, false).result.definitions[0]

  // Wait for the restored definition's HMR before another test can open this shared fixture.
  await expect.poll(() => editorDefinitions(page)).toContainEqual(expected)
}

async function seek(page: Page, time: number) {
  await setPlayhead(page, time)

  await expectMessage(page, 'Previewing')
}

async function track(page: Page, target: string, property: string) {
  const toggle = page.getByRole('button', { name: `Toggle ${target} tracks` })

  if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
    await toggle.click()
  }

  await page.getByRole('button', { name: `Select ${target}.${property}`, exact: true }).click()
}

async function save(page: Page) {
  await expectMessage(page, 'Previewing')
  await page.getByRole('button', { name: 'Save to source' }).click()
  await expectMessage(page, 'All shared instances are synchronized')
}

test('docked timeline scrubs both ways, isolates instances, and yields to application state', async ({
  page,
}) => {
  await open(page)
  const first = application(page).getByRole('switch', { name: 'Notifications', exact: true })
  const second = application(page).getByRole('switch', { name: 'Product updates', exact: true })
  await expect(page.getByRole('region', { name: 'Liva motion editor' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Toggle thumb tracks' })).toHaveAttribute(
    'aria-expanded',
    'false',
  )
  await track(page, 'thumb', 'scale')
  await expect(page.locator('[data-track="thumb.scale"]').getByRole('button')).toHaveCount(4)

  await seek(page, 350)
  await expect(first).toHaveCSS('background-color', 'rgb(52, 178, 123)')
  await expect(first).toHaveAttribute('aria-checked', 'false')
  await expect(second).toHaveCSS('background-color', 'rgb(136, 136, 136)')
  await seek(page, 0)
  await expect(first).toHaveCSS('background-color', 'rgb(136, 136, 136)')
  await seek(page, 100)
  await expect
    .poll(() => first.evaluate((el) => getComputedStyle(el).backgroundColor))
    .not.toBe('rgb(136, 136, 136)')

  await page.getByRole('button', { name: 'End preview', exact: true }).click()
  await expect.poll(() => application(page).evaluate(() => document.getAnimations().length)).toBe(0)
  await expect(first).toHaveCSS('background-color', 'rgb(136, 136, 136)')
  await seek(page, 100)
  await first.click()
  await expect(first).toHaveAttribute('aria-checked', 'true')
  await expectMessage(page, 'Application state superseded')
  await expect.poll(() => application(page).evaluate(() => document.getAnimations().length)).toBe(0)
  await expect(first).toHaveCSS('background-color', 'rgb(52, 178, 123)')
})

test('transition frame edits reject collisions without losing the selected source', async ({
  page,
}) => {
  await open(page)
  await track(page, 'thumb', 'scale')
  await page.getByRole('button', { name: 'thumb.scale 40%', exact: true }).click()
  await page.getByLabel('Keyframe source value', { exact: true }).fill('1.5')
  await page.getByRole('button', { name: 'Apply keyframe', exact: true }).click()
  await expectMessage(page, 'Previewing')

  await page.getByLabel('Keyframe percentage', { exact: true }).fill('70')
  await page.getByRole('button', { name: 'Apply keyframe', exact: true }).click()
  await expectMessage(page, 'Duplicate declaration')
  await expect(page.getByRole('button', { name: 'thumb.scale 40%', exact: true })).toBeVisible()
})

test('duration edits preserve frame offsets and spring editing uses typed expressions', async ({
  page,
}) => {
  await open(page)
  await track(page, 'thumb', 'scale')
  await page.getByLabel('Track duration', { exact: true }).fill('700')
  await page.getByRole('button', { name: 'Apply timing', exact: true }).click()
  await expectMessage(page, 'Previewing')
  await page.getByRole('button', { name: 'thumb.scale 40%', exact: true }).click()
  await expect(page.getByLabel('Keyframe percentage', { exact: true })).toHaveValue('40')

  await track(page, 'thumb', 'translate')
  await expect(page.getByRole('button', { name: 'New keyframe at playhead' })).toBeDisabled()
  await page.getByLabel('Timing mode').selectOption('spring-duration')
  await page.getByLabel('Track duration').fill('400')
  await page.getByRole('button', { name: 'Apply timing', exact: true }).click()

  const thumb = application(page)
    .getByRole('switch', { name: 'Notifications', exact: true })
    .getByTestId('thumb')
  await expect
    .poll(() =>
      thumb.evaluate((element) => {
        const effects = element.getAnimations().map(({ effect }) => effect)
        const trackEffect = (property: string) =>
          effects.find(
            (effect): effect is KeyframeEffect =>
              effect instanceof KeyframeEffect &&
              effect.getKeyframes().some((frame) => property in frame),
          )
        const scale = trackEffect('scale')

        return {
          translate: trackEffect('translate')?.getTiming(),
          scale: {
            duration: scale?.getTiming().duration,
            offsets: scale?.getKeyframes().map((frame) => frame.offset),
          },
        }
      }),
    )
    .toMatchObject({
      translate: { duration: 400, easing: expect.stringMatching(/^linear\(/) },
      scale: { duration: 700, offsets: [0, 0.4, 0.7, 1] },
    })

  await expectMessage(page, 'Previewing')
  await expect(page.getByLabel('Track duration', { exact: true })).toHaveValue('400')
})

test('playback pauses and End preview releases preview effects while retaining draft', async ({
  page,
}) => {
  await installPlaybackClock(page)
  await open(page)
  await track(page, 'thumb', 'scale')
  await page.getByLabel('Track duration', { exact: true }).fill('3000')
  await page.getByRole('button', { name: 'Apply timing', exact: true }).click()
  await expectMessage(page, 'Previewing')

  const draft = () => application(page).evaluate(() => window.__LIVA_EDITOR__!.draft)
  const applied = await draft()
  expect(applied).toMatchObject([
    {
      op: 'timing',
      path: expect.stringMatching(/\/target\/thumb\/property\/scale$/),
      value: expect.stringContaining('duration: 3000'),
    },
  ])

  await page.clock.pauseAt(playbackStart)
  await page.getByRole('button', { name: 'Play', exact: true }).click()
  await page.clock.runFor(1000)
  await expectPlayhead(page, 1000)
  await expectPreviewEffectsAtPlayhead(page)

  const paused = await playhead(page)
  await page.getByRole('button', { name: 'Pause', exact: true }).click()
  await page.clock.runFor(1000)
  expect(await playhead(page)).toBe(paused)
  await expectPreviewEffectsAtPlayhead(page)

  const thumb = application(page)
    .getByRole('switch', { name: 'Notifications', exact: true })
    .getByTestId('thumb')
  const duration = await thumb.evaluate((element) => {
    const scale = element
      .getAnimations()
      .find(
        ({ effect }) =>
          effect instanceof KeyframeEffect &&
          effect.getKeyframes().some((frame) => 'scale' in frame),
      )
    return scale?.effect?.getTiming().duration
  })
  expect(duration).toBe(3000)

  await page.getByRole('button', { name: 'End preview', exact: true }).click()
  await expect.poll(() => application(page).evaluate(() => document.getAnimations().length)).toBe(0)
  await expect(page.getByLabel('Track duration', { exact: true })).toHaveValue('3000')
  expect(await draft()).toEqual(applied)
})

async function controlledPlayback(page: Page) {
  await installPlaybackClock(page)
  await open(page)
  await seek(page, 0)
  await page.clock.pauseAt(playbackStart)
}

async function timelineDuration(page: Page) {
  const readout = await page.getByLabel('Playback time').innerText()
  return Number(readout.split('/')[1]?.replace('ms', '').trim())
}

async function expectPlayhead(page: Page, position: number) {
  // The most recent RAF can lag the clock by one 16 ms frame.
  expect(Math.abs((await playhead(page)) - position)).toBeLessThanOrEqual(17)
}

async function expectPreviewEffectsAtPlayhead(page: Page) {
  const position = await playhead(page)
  const times = await application(page).evaluate(() =>
    document.getAnimations().map((effect) => Number(effect.currentTime)),
  )

  expect(times.length).toBeGreaterThan(0)

  for (const time of times) {
    expect(Math.abs(time - position)).toBeLessThanOrEqual(1)
  }
}

async function playhead(page: Page) {
  return Number(await page.getByLabel('Playhead').inputValue())
}

test('speed scales animation time and changes continuously during playback', async ({ page }) => {
  await controlledPlayback(page)
  const duration = await timelineDuration(page)
  await expect(page.getByRole('combobox', { name: 'Speed', exact: true })).toHaveValue('1')
  await page.getByRole('combobox', { name: 'Speed', exact: true }).selectOption('0.1')
  await page.getByRole('button', { name: 'Play', exact: true }).click({ force: true })

  await page.clock.runFor(1000)
  await expectPlayhead(page, 100)
  await expectPreviewEffectsAtPlayhead(page)

  await page.getByRole('combobox', { name: 'Speed', exact: true }).selectOption('0.5')
  await expectPlayhead(page, 100)
  await expectPreviewEffectsAtPlayhead(page)

  await page.clock.runFor(200)
  await expectPlayhead(page, 200)

  await page.getByRole('button', { name: 'Pause', exact: true }).click({ force: true })
  const paused = await playhead(page)

  await page.clock.runFor(1000)
  expect(await playhead(page)).toBe(paused)

  await page.getByRole('button', { name: 'Play', exact: true }).click({ force: true })
  await page.clock.runFor(100)
  await expectPlayhead(page, paused + 50)

  await page.clock.runFor(duration * 2)
  await expect(page.getByLabel('Playback time')).toHaveText(`${duration} / ${duration} ms`)
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible()
  expect(await application(page).evaluate(() => window.__LIVA_EDITOR__!.draft)).toEqual([])
})

test('loop carries elapsed time, preserves speed, and stops after the current pass', async ({
  page,
}) => {
  await controlledPlayback(page)
  const duration = await timelineDuration(page)
  const loop = page.getByRole('button', { name: 'Loop', exact: true })
  await expect(loop).toHaveAttribute('aria-pressed', 'false')
  await page.getByRole('combobox', { name: 'Speed', exact: true }).selectOption('0.5')
  await page.getByRole('button', { name: 'Play', exact: true }).click({ force: true })
  await page.clock.runFor(200)

  await loop.click({ force: true })
  await expectPlayhead(page, 100)
  await expectPreviewEffectsAtPlayhead(page)

  await page.clock.runFor(duration * 3)
  await expectPlayhead(page, 100 + duration / 2)
  await expectPreviewEffectsAtPlayhead(page)

  await page.clock.runFor(duration)
  await expectPlayhead(page, 100)
  await expectPreviewEffectsAtPlayhead(page)
  await expect(loop).toHaveAttribute('aria-pressed', 'true')

  await page.getByRole('button', { name: 'Pause', exact: true }).click({ force: true })
  const paused = await playhead(page)
  await page.clock.runFor(500)
  expect(await playhead(page)).toBe(paused)

  await page.getByRole('button', { name: 'Play', exact: true }).click({ force: true })
  await loop.click({ force: true })
  await expect(loop).toHaveAttribute('aria-pressed', 'false')

  await page.clock.runFor(duration)
  await expectPlayhead(page, paused + duration / 2)
  await expectPreviewEffectsAtPlayhead(page)

  await page.clock.runFor(duration)
  await expect(page.getByLabel('Playback time')).toHaveText(`${duration} / ${duration} ms`)
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible()
})

test('ending loop playback cancels future frames and releases effects', async ({ page }) => {
  await controlledPlayback(page)
  const duration = await timelineDuration(page)
  await page.getByRole('button', { name: 'Loop', exact: true }).click({ force: true })
  await page.getByRole('button', { name: 'Play', exact: true }).click({ force: true })
  await page.clock.runFor(duration + 100)

  await expectPlayhead(page, 100)
  await expectPreviewEffectsAtPlayhead(page)
  await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible()

  await page.getByRole('button', { name: 'End preview', exact: true }).click({ force: true })
  const ended = await playhead(page)
  await page.clock.runFor(1000)
  expect(await playhead(page)).toBe(ended)
  expect(await application(page).evaluate(() => document.getAnimations().length)).toBe(0)
  expect(await application(page).evaluate(() => window.__LIVA_EDITOR__!.draft)).toEqual([])
})

test('playback preferences survive form remounts and reset on reload', async ({ page }) => {
  await open(page)
  const instances = page.getByLabel('Preview instance')
  const selected = instances.getByRole('button', { name: / · toggle$/, pressed: true })
  await expect(selected).toHaveText('Notifications · toggle')

  await page.getByRole('combobox', { name: 'Speed', exact: true }).selectOption('0.25')
  const loop = page.getByRole('button', { name: 'Loop', exact: true })
  await loop.focus()
  await page.keyboard.press('Space')
  await expect(loop).toBeFocused()
  await expect(loop).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible()

  await instances.getByRole('button', { name: 'Product updates · toggle', exact: true }).click()

  await expect(selected).toHaveText('Product updates · toggle')
  await expect(page.getByRole('combobox', { name: 'Speed', exact: true })).toHaveValue('0.25')
  await expect(loop).toHaveAttribute('aria-pressed', 'true')

  await open(page)
  await expect(page.getByRole('combobox', { name: 'Speed', exact: true })).toHaveValue('1')
  await expect(loop).toHaveAttribute('aria-pressed', 'false')
})

test(
  'timeline saves timing, new frames and endpoint state values with shared HMR',
  { lock: '-exclusive-' },
  async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Shared source writes run once')
    const original = await readFile(file, 'utf8')

    try {
      await open(page, true)
      await track(page, 'box', 'background-color')
      await page.getByLabel('Track duration', { exact: true }).fill('200')
      await page.getByRole('button', { name: 'Apply timing', exact: true }).click()
      await expectMessage(page, 'Previewing')
      await seek(page, 100)
      await page.getByRole('button', { name: 'New keyframe at playhead' }).click()
      await page.getByLabel('Keyframe source value', { exact: true }).fill('purple')
      await page.getByRole('button', { name: 'Add keyframe', exact: true }).click()

      const first = application(page).getByRole('button', { name: 'First', exact: true })
      await expect(first).toHaveCSS('background-color', 'rgb(128, 0, 128)')
      expect(await readFile(file, 'utf8')).toBe(original)
      await save(page)

      const saved = await readFile(file, 'utf8')
      expect(saved).toContain('transition off -> on')
      expect(saved).toContain('@tween(duration: 200, easing: ease)')
      expect(saved).toContain('50%')
      expect(saved).toContain('%: purple')
      expect(saved.slice(0, saved.indexOf('<liva'))).toBe(
        original.slice(0, original.indexOf('<liva')),
      )
      await chooseDeclaration(page, 'selection')
      await track(page, 'box', 'background-color')
      await page.getByRole('button', { name: 'box.background-color 50%', exact: true }).click()
      await page.getByRole('button', { name: 'Delete keyframe', exact: true }).click()
      await save(page)
      expect(await readFile(file, 'utf8')).not.toContain('purple')

      await track(page, 'box', 'background-color')
      await page.getByLabel('Source value', { exact: true }).fill('green')
      await page.getByRole('button', { name: 'Apply value', exact: true }).click()
      await save(page)
      expect(await readFile(file, 'utf8')).toContain('background-color: green')
    } finally {
      await restoreEditorToggle(page, original)
    }
  },
)

test(
  'Instant timing saves, previews immediately, and removes back to inherited timing',
  { lock: '-exclusive-' },
  async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Shared source writes run once')
    const original = await readFile(file, 'utf8')

    try {
      await open(page, true)
      await track(page, 'box', 'background-color')
      await page.getByLabel('Timing mode').selectOption('instant')
      await expect(page.getByLabel('Track duration')).toHaveCount(0)
      await expect(page.getByLabel('Track easing')).toHaveCount(0)
      await page.getByRole('button', { name: 'Apply timing', exact: true }).click()
      await expectMessage(page, 'Previewing')

      await seek(page, 0)
      const first = application(page).getByRole('button', { name: 'First', exact: true })
      await expect(first).toHaveCSS('background-color', 'rgb(0, 0, 255)')

      await save(page)

      expect(await readFile(file, 'utf8')).toContain('@instant')

      await chooseDeclaration(page, 'selection')
      await track(page, 'box', 'background-color')
      await expect(page.getByLabel('Timing mode')).toHaveValue('instant')
      await page.getByRole('button', { name: 'Remove timing override', exact: true }).click()
      await expectMessage(page, 'Previewing')
      await expect(page.getByLabel('Timing mode')).toHaveValue('tween')
      await expect(page.getByLabel('Track duration')).toHaveValue('50')
    } finally {
      await restoreEditorToggle(page, original)
    }
  },
)

test(
  'Instant edits remain immediate when a motion shadows instant',
  { lock: '-exclusive-' },
  async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Shared source writes run once')
    const original = await readFile(file, 'utf8')

    try {
      await open(page, true)
      await writeFile(
        file,
        original.replace(
          'motion motion(checked: boolean) {',
          'motion motion(checked: boolean) {\n  let instant = tween(duration: 200)',
        ),
      )
      await expect
        .poll(() =>
          application(page).evaluate(() =>
            [...window.__LIVA_EDITOR__!.entries.values()].some((entry) =>
              entry.binding.definition.letBindings?.some((binding) => binding.name === 'instant'),
            ),
          ),
        )
        .toBe(true)
      await open(page, true)
      await track(page, 'box', 'background-color')
      await page.getByLabel('Timing mode').selectOption('instant')
      await page.getByRole('button', { name: 'Apply timing', exact: true }).click()
      await expectMessage(page, 'Previewing')

      await seek(page, 0)
      await expect(application(page).getByRole('button', { name: 'First', exact: true })).toHaveCSS(
        'background-color',
        'rgb(0, 0, 255)',
      )

      await save(page)

      expect(await readFile(file, 'utf8')).toContain('@tween(duration: 0)')
    } finally {
      await restoreEditorToggle(page, original)
    }
  },
)

async function openSelf(page: Page) {
  await openEditor(page, '/tests/editor-self.html')
  await expect(page.getByLabel('Playhead')).toBeVisible()
}

test('explicit self application transitions apply block and enclosing timing independently', async ({
  page,
}) => {
  await page.goto(`${base}/tests/editor-self.html`)
  const root = page.getByRole('button', { name: 'Self fixture', exact: true })
  await expect(root).toHaveCSS('opacity', '1')

  // The 200ms scale can finish before Playwright returns from click().
  await root.evaluate((element) => {
    const previous = element.getAnimations()
    const observer = new MutationObserver(() => {
      observer.disconnect()

      for (const animation of element.getAnimations()) {
        const { effect } = animation
        if (
          !previous.includes(animation) &&
          effect instanceof KeyframeEffect &&
          effect.getKeyframes().some((frame) => 'scale' in frame || 'opacity' in frame)
        ) {
          animation.pause()
          animation.currentTime = 100
        }
      }
    })
    observer.observe(element, { attributeFilter: ['aria-pressed'] })
  })

  await root.click()

  await expect(root).toHaveCSS('opacity', '0.875')
  await expect(root).toHaveCSS('scale', '1.25')
  await expect(root).toHaveAttribute('aria-pressed', 'true')
})

test('explicit self transition previews keep timing local to the authored block', async ({
  page,
}) => {
  await openSelf(page)
  await chooseDeclaration(page, 'selection')
  await track(page, 'self', 'opacity')
  await expect(page.getByLabel('Track duration')).toHaveValue('400')

  await track(page, 'self', 'scale')
  await expect(page.getByLabel('Track duration')).toHaveValue('200')
  await seek(page, 100)

  const root = application(page).getByRole('button', { name: 'Self fixture', exact: true })
  await expect(root).toHaveCSS('opacity', '0.875')
  await expect(root).toHaveCSS('scale', '1.25')
  await expect(root).toHaveAttribute('aria-pressed', 'false')
})

for (const phase of ['enter', 'leave']) {
  test(`explicit self ${phase} previews distinguish block and enclosing timing`, async ({
    page,
  }) => {
    await openSelf(page)
    await chooseLifecycle(page, `${phase}-default`)
    await track(page, 'self', 'opacity')
    await expect(page.getByLabel('Track duration')).toHaveValue('400')

    await track(page, 'self', 'scale')
    await expect(page.getByLabel('Track duration')).toHaveValue('200')
    await seek(page, 100)

    const root = application(page).getByRole('button', { name: 'Self fixture', exact: true })
    await expect(root).toHaveCSS('opacity', phase === 'enter' ? '0.25' : '0.75')
    await expect(root).toHaveCSS('scale', '0.9')
  })
}

const selfSaveTest = editorSaveTest(
  new URL('../../playground/tests/EditorSelf.vue', import.meta.url),
  1,
)

selfSaveTest(
  'explicit self timing overrides save locally and remove back to block timing',
  { lock: '-exclusive-' },
  async ({ page, fixture }) => {
    const source = fixture.file

    await openSelf(page)
    await chooseDeclaration(page, 'selection')
    await track(page, 'self', 'scale')
    await page.getByLabel('Track duration').fill('300')
    await page.getByRole('button', { name: 'Apply timing', exact: true }).click()
    await expectMessage(page, 'Previewing')
    await expect(page.getByLabel('Track duration')).toHaveValue('300')

    await save(page)

    const saved = await readFile(source, 'utf8')
    expect(saved).toContain('self {')
    expect(saved).toContain('opacity ~> {}')
    expect(saved).toContain('@tween(duration: 200, easing: linear)')
    expect(saved).toContain('@tween(duration: 300, easing: linear)')

    await chooseDeclaration(page, 'selection')
    await track(page, 'self', 'scale')
    await page.getByRole('button', { name: 'Remove timing override', exact: true }).click()
    await expectMessage(page, 'Previewing')
    await expect(page.getByLabel('Track duration')).toHaveValue('200')
  },
)

test('editor rejects invalid sessions, origins, hosts and oversized requests', async ({ page }) => {
  const inspecting = page.waitForRequest(
    (request) =>
      request.method() === 'POST' && new URL(request.url()).pathname === '/__liva/editor',
  )

  await open(page)

  const token = await (await inspecting).headerValue('X-Liva-Session')

  if (!token) {
    throw new Error('The editor request did not include a session token')
  }

  const headers = { 'X-Liva-Session': token, Origin: base, 'Content-Type': 'application/json' }
  for (const invalid of [
    { 'X-Liva-Session': 'invalid' },
    { Origin: 'https://example.com' },
    { Host: 'example.com:4180' },
  ] as Record<string, string>[]) {
    const response = await page.request.post(`${base}/__liva/editor`, {
      headers: { ...headers, ...invalid },
      data: {},
    })
    expect(response.status()).toBe(403)
  }
  const oversized = await page.request.post(`${base}/__liva/editor`, {
    headers,
    data: 'x'.repeat(65537),
  })
  expect(oversized.status()).toBe(413)
})

test('timeline pointer gestures seek without changing source frames or timing', async ({
  page,
}) => {
  await open(page, true)
  await track(page, 'box', 'background-color')

  const lane = page.locator('[data-track="box.background-color"]')

  await lane.dblclick({ position: { x: 20, y: 18 }, modifiers: ['Alt'] })
  await expect(page.getByRole('button', { name: 'Add keyframe', exact: true })).toHaveCount(0)
  await expect(
    page.getByRole('button', { name: 'Resize box.background-color', exact: true }),
  ).toHaveCount(0)
  expect(await application(page).evaluate(() => window.__LIVA_EDITOR__!.draft)).toEqual([])
})

test('selection, discard, ending preview and application updates invalidate pending previews', async ({
  page,
}) => {
  await open(page)
  await track(page, 'thumb', 'scale')

  const frame = application(page)
  const draft = () => frame.evaluate(() => window.__LIVA_EDITOR__!.draft)
  const previewActive = () => frame.evaluate(() => window.__LIVA_EDITOR__!.previewActive)
  const selected = () => frame.evaluate(() => window.__LIVA_EDITOR__!.selected?.id)
  const [first, second] = await frame.evaluate(() => [...window.__LIVA_EDITOR__!.entries.keys()])
  const duration = page.getByLabel('Track duration', { exact: true })
  const apply = page.getByRole('button', { name: 'Apply timing', exact: true })
  const discard = page.getByRole('button', { name: 'Discard changes', exact: true })

  async function expectReset() {
    expect(await selected()).toBe(second)
    expect(await draft()).toEqual([])
    expect(await previewActive()).toBe(false)
    expect(await frame.evaluate(() => document.getAnimations().length)).toBe(0)
    await expect(duration).toHaveValue('350')
  }

  expect(await selected()).toBe(first)
  expect(second).toEqual(expect.any(String))

  for (const action of ['select', 'active discard', 'discard', 'end', 'application'] as const) {
    await duration.fill('600')
    await apply.click()
    await expectMessage(page, 'Previewing')
    await expect.poll(previewActive).toBe(true)

    if (action === 'active discard') {
      await discard.click()
      await track(page, 'thumb', 'scale')
      await expectReset()
      continue
    }

    const remount = action === 'select' || action === 'discard'
    const previous = await draft()
    expect(previous).toContainEqual(
      expect.objectContaining({ op: 'timing', value: 'tween(duration: 600, easing: easeOut)' }),
    )

    await duration.fill('700')

    // Remounting clears the draft before the reply arrives. Observe the actual
    // controller promise so the reset checks run after it handles that reply.
    await using preview = await frame.evaluateHandle(() => {
      const controller = window.__LIVA_EDITOR__!
      const original = controller.previewComposition.bind(controller)
      const call: { result?: ReturnType<typeof original> } = {}

      controller.previewComposition = (...args) => {
        controller.previewComposition = original
        call.result = original(...args)
        return call.result
      }

      return call
    })

    let release!: () => void
    const cancelled = new Promise<void>((resolve) => {
      release = resolve
    })
    await page.route(
      '**/__liva/editor',
      async (route) => {
        const response = await route.fetch()
        await cancelled
        await route.fulfill({ response })
      },
      { times: 1 },
    )

    const pending = page.waitForRequest('**/__liva/editor')
    try {
      await apply.click()
      const request = (await pending).postDataJSON()
      expect(request.instanceId).toBe(action === 'select' ? first : second)
      expect(request.sequence).toEqual(expect.any(Number))
      expect(request.action).toBe('preview')
      expect(request.edits).toEqual([
        ...previous,
        expect.objectContaining({ op: 'timing', value: 'tween(duration: 700, easing: easeOut)' }),
      ])

      expect(await draft()).toEqual(request.edits)

      if (remount) {
        if (action === 'select') {
          await page
            .getByLabel('Preview instance')
            .getByRole('button', { name: 'Product updates · toggle', exact: true })
            .click()
        } else {
          await discard.click()
        }

        await track(page, 'thumb', 'scale')
        await expectReset()
      } else if (action === 'end') {
        await page.getByRole('button', { name: 'End preview' }).click()
      } else {
        await frame.getByRole('switch', { name: 'Product updates' }).click()
        await expectMessage(page, 'Application state superseded')
      }

      if (!remount) {
        expect(await draft()).toEqual(request.edits)
      }
    } finally {
      release()
    }

    const request = await pending
    const response = await request.response()

    if (!response) {
      throw new Error('Missing preview response')
    }

    expect(response.ok()).toBe(true)
    expect((await response.json()).sequence).toBe(request.postDataJSON().sequence)

    await preview.evaluate(async ({ result }) => {
      if (!result) {
        throw new Error('Missing preview call')
      }

      await result
    })

    if (remount) {
      await expectReset()
      continue
    }

    // The form restores the previous draft only after processing the cancelled preview.
    await expect.poll(draft).toEqual(previous)
    expect(await previewActive()).toBe(false)
  }
})

test('manual scrubbing survives reduced-motion changes and unmount releases effects', async ({
  page,
}) => {
  await open(page)
  const first = application(page).getByRole('switch', { name: 'Notifications', exact: true })
  await seek(page, 100)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await seek(page, 0)
  await expect(first).toHaveCSS('background-color', 'rgb(136, 136, 136)')
  await seek(page, 350)
  await expect(first).toHaveCSS('background-color', 'rgb(52, 178, 123)')

  // Seek back into the shorter tracks before capturing the animations that unmount must cancel.
  await seek(page, 100)
  await using animations = await first.evaluateHandle((element) =>
    element.getAnimations({ subtree: true }),
  )
  expect(await animations.evaluate((tracks) => tracks.length)).toBeGreaterThan(0)

  await application(page)
    .getByRole('button', { name: 'Unmount switches', exact: true })
    .evaluate((element: HTMLButtonElement) => element.click())
  await expect.poll(() => application(page).evaluate(() => document.getAnimations().length)).toBe(0)
  expect(await application(page).evaluate(() => window.__LIVA_EDITOR__!.previewActive)).toBe(false)

  const states = await animations.evaluate((tracks) =>
    tracks.map((animation) => animation.playState),
  )
  for (const state of states) {
    expect(state).toBe('idle')
  }
})

for (const reducedMotion of ['reduce', 'no-preference'] as const) {
  test(`preview plays, pauses and seeks with ${reducedMotion}`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion })
    await controlledPlayback(page)

    const duration = await timelineDuration(page)
    const play = page.getByRole('button', { name: 'Play', exact: true })

    await play.click({ force: true })
    await page.clock.runFor(100)

    await expectPlayhead(page, 100)
    await expectPreviewEffectsAtPlayhead(page)

    await page.getByRole('button', { name: 'Pause', exact: true }).click({ force: true })
    const paused = await playhead(page)
    await page.clock.runFor(duration)

    expect(await playhead(page)).toBe(paused)

    await seek(page, 50)
    await expectPreviewEffectsAtPlayhead(page)

    await play.click({ force: true })
    await page.clock.runFor(duration)

    expect(await playhead(page)).toBe(duration)
    await expect(play).toBeVisible()
  })
}

test('an unsettled spring keeps its parameter controls available for correction', async ({
  page,
}) => {
  await page.route('**/__liva/editor', async (route) => {
    const response = await route.fetch()
    const reply = await response.json()
    if (route.request().postDataJSON().action === 'inspect') {
      const property = reply.definition.layers[0].targets
        .find((target: any) => target.name === 'thumb')
        .properties.find((candidate: any) => candidate.name === 'translate')
      property.timingExpression = undefined
      property.timing = { kind: 'spring-physics', stiffness: 300, damping: 0.000001, mass: 1 }
    }
    await route.fulfill({ response, json: reply })
  })
  await open(page)
  await track(page, 'thumb', 'translate')
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeDisabled()

  await page.getByLabel('Damping', { exact: true }).fill('20')
  await page.getByRole('button', { name: 'Apply timing', exact: true }).click()
  await expectMessage(page, 'Previewing')
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeEnabled()
})

async function openLifecycle(page: Page) {
  await openLifecycleEditor(page, '/tests/editor-lifecycle.html')
  await expect(page.getByLabel('Playhead')).toBeVisible()
}

test('lifecycle previews capture templates, isolate instances, scrub and restore without removing DOM', async ({
  page,
}) => {
  await openLifecycle(page)
  const first = application(page).getByRole('button', { name: 'First lifecycle', exact: true })
  const second = application(page).getByRole('button', { name: 'Second lifecycle', exact: true })

  await chooseLifecycle(page, 'enter-default')
  await page.getByRole('button', { name: 'Set end state' }).click()
  await page.getByRole('button', { name: 'active Off', exact: true }).click()
  await page.getByRole('button', { name: 'Confirm' }).click()
  await track(page, 'body', 'opacity')
  await seek(page, 100)

  await expect(first).toHaveCSS('opacity', '0.6')
  await expect(second).toHaveCSS('opacity', '1')
  await expect(first).toHaveAttribute('aria-pressed', 'false')

  await chooseLifecycle(page, 'leave-default')
  await page.getByRole('button', { name: 'Set end state' }).click()
  await page.getByRole('button', { name: 'active Off', exact: true }).click()
  await page.getByRole('button', { name: 'Confirm' }).click()
  await seek(page, 200)
  await expect(first).toHaveCSS('opacity', '0')
  await expect(first).toHaveCount(1)
  await seek(page, 100)
  await expect(first).toHaveCSS('opacity', '0.5')

  await page.getByRole('button', { name: 'End preview', exact: true }).click()
  await expect(first).toHaveCSS('opacity', '1')
  await expect.poll(() => application(page).evaluate(() => document.getAnimations().length)).toBe(0)
})

for (const phase of ['enter', 'leave']) {
  test(`${phase} loops seek existing effects without changing presence`, async ({ page }) => {
    await installPlaybackClock(page)
    await openLifecycle(page)
    await chooseLifecycle(page, `${phase}-default`)
    await seek(page, 0)

    // Changing the destination can end the Set start preview without clearing its message.
    await expect
      .poll(() => application(page).evaluate(() => window.__LIVA_EDITOR__!.previewActive))
      .toBe(true)

    const duration = await timelineDuration(page)
    const first = application(page).getByRole('button', { name: 'First lifecycle', exact: true })

    await page.clock.pauseAt(playbackStart)
    await page.getByRole('button', { name: 'Loop', exact: true }).click({ force: true })
    await page.getByRole('button', { name: 'Play', exact: true }).click({ force: true })
    await page.clock.runFor(duration * 3 + 100)

    await expectPlayhead(page, 100)
    await expectPreviewEffectsAtPlayhead(page)
    await expect(first).toHaveCount(1)
    await expect(first).toBeVisible()
    await expect(first).toHaveAttribute('aria-pressed', 'false')

    await page.getByRole('button', { name: 'End preview', exact: true }).click({ force: true })
    await expect(first).toHaveCSS('opacity', '1')
    expect(await application(page).evaluate(() => document.getAnimations().length)).toBe(0)
  })
}

test('loop continues across a reduced-motion change until manual scrubbing', async ({ page }) => {
  await controlledPlayback(page)
  const duration = await timelineDuration(page)
  await page.getByRole('button', { name: 'Loop', exact: true }).click({ force: true })
  await page.getByRole('button', { name: 'Play', exact: true }).click({ force: true })
  await page.clock.runFor(100)

  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.clock.runFor(duration + 100)

  await expectPlayhead(page, 200)
  await expectPreviewEffectsAtPlayhead(page)
  await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible()

  await seek(page, 50)
  await page.clock.runFor(duration * 3)
  expect(await playhead(page)).toBe(50)
})

const lifecycleSaveTest = editorSaveTest(
  new URL('../../playground/tests/EditorLifecycle.vue', import.meta.url),
  2,
)

lifecycleSaveTest(
  'motion-level lifecycle edits save with shared HMR',
  { lock: '-exclusive-' },
  async ({ page, fixture }) => {
    const { file: lifecycleFile, original } = fixture

    await openLifecycle(page)
    await chooseLifecycle(page, 'enter-default')
    await page.getByRole('button', { name: 'Set end state' }).click()
    await page.getByRole('button', { name: 'active On', exact: true }).click()
    await page.getByRole('button', { name: 'Confirm' }).click()
    await track(page, 'body', 'opacity')
    await page.getByRole('button', { name: 'body.opacity 0%', exact: true }).click()
    await page.getByLabel('Keyframe source value', { exact: true }).fill('${start * 2}')
    await page.getByRole('button', { name: 'Apply keyframe', exact: true }).click()

    const first = application(page).getByRole('button', { name: 'First lifecycle', exact: true })
    await expect(first).toHaveCSS('opacity', '0.4')
    await save(page)

    expect(await readFile(lifecycleFile, 'utf8')).toContain('0%: ${start * 2}')

    await chooseLifecycle(page, 'leave-default')
    await page.getByRole('button', { name: 'Set end state' }).click()
    await page.getByRole('button', { name: 'active Off', exact: true }).click()
    await page.getByRole('button', { name: 'Confirm' }).click()
    await track(page, 'body', 'opacity')
    await page.getByLabel('Track duration', { exact: true }).fill('500')
    await page.getByRole('button', { name: 'Apply timing', exact: true }).click()

    await expect.poll(() => timelineDuration(page)).toBe(500)
    await save(page)

    const saved = await readFile(lifecycleFile, 'utf8')
    expect(saved).toContain('@tween(duration: 200, easing: linear)\n  leave')
    expect(saved).toContain('@tween(duration: 500, easing: linear)')
    expect(saved.slice(0, saved.indexOf('<liva'))).toBe(
      original.slice(0, original.indexOf('<liva')),
    )
  },
)

const editorHmrTest = test.extend<{ editorHmr: { source: URL; origin: string } }>({
  async editorHmr({ browserName }, use) {
    test.skip(browserName !== 'chromium', 'Editor source HMR runs once')

    const workspace = new URL('../../', import.meta.url)
    const editor = new URL('packages/editor/', workspace)
    const directory = await mkdtemp(join(await realpath(tmpdir()), 'liva-editor-hmr-'))
    const source = pathToFileURL(join(directory, 'src') + sep)

    try {
      await Promise.all([
        cp(new URL('src/', editor), source, { recursive: true }),
        symlink(new URL('node_modules/', editor), join(directory, 'node_modules'), 'junction'),
      ])

      const configure = configurePlayground(source)
      const config = await configure({ command: 'serve', mode: 'development' })
      const server = await createServer({
        ...config,
        configFile: false,
        root: fileURLToPath(new URL('playground/', workspace)),
        cacheDir: join(directory, '.vite'),
        server: {
          host: '127.0.0.1',
          port: 0,
          fs: { allow: [directory, fileURLToPath(workspace)] },
        },
      })

      try {
        await server.listen()
        const origin = server.resolvedUrls?.local[0]

        if (!origin) {
          throw new Error('Expected the editor HMR server to listen on a local URL')
        }

        await use({ source, origin: new URL(origin).origin })
      } finally {
        await server.close()
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  },
})

editorHmrTest.describe('editor source HMR', () => {
  const cases = [
    {
      name: 'parent template',
      file: 'EditorPanel.vue',
      from: 'Preview instance',
      to: 'Choose instance',
      role: 'list',
      label: 'Choose instance',
    },
    {
      name: 'child template',
      file: 'EditorForm.vue',
      from: '>End preview</AppButton>',
      to: '>Stop preview</AppButton>',
      role: 'button',
      label: 'Stop preview',
    },
    {
      name: 'styles',
      file: 'EditorPanel.vue',
      from: 'padding: 10px 14px;',
      to: 'padding: 13px 21px;',
    },
    {
      name: 'script',
      file: 'EditorPanel.vue',
      from: 'const inspectionVersion = ref(0)',
      to: 'const inspectionVersion = ref(1)',
    },
  ] as const

  for (const entry of cases) {
    editorHmrTest(
      `updates ${entry.name} without a page reload or duplicate hosts`,
      async ({ page, editorHmr }) => {
        const sourceFile = new URL('components/' + entry.file, editorHmr.source)
        const source = await readFile(sourceFile, 'utf8')
        const errors: string[] = []
        page.on('pageerror', (error) => errors.push(error.message))

        await open(page, false, editorHmr.origin)
        await track(page, 'thumb', 'scale')
        await page.getByLabel('Track duration', { exact: true }).fill('700')
        await page.getByRole('button', { name: 'Apply timing', exact: true }).click()
        await expectMessage(page, 'Previewing')

        const selectedInstance = page
          .getByRole('list', { name: /^(Preview|Choose) instance$/ })
          .locator('[aria-pressed=true]')
        const selected = await selectedInstance.innerText()
        const draft = await application(page).evaluate(() =>
          JSON.stringify(window.__LIVA_EDITOR__!.draft),
        )
        await page.evaluate(() => {
          document.documentElement.dataset.hmrDocument = 'original'
        })

        await writeFile(sourceFile, source.replace(entry.from, entry.to))

        if ('label' in entry) {
          await expect(page.getByRole(entry.role, { name: entry.label, exact: true })).toBeVisible()
          await expect(page.getByLabel('Playhead')).toBeVisible()
        } else {
          if (entry.name === 'styles') {
            await expect(page.getByTestId('motions-header')).toHaveCSS(
              'padding-inline-start',
              '21px',
            )
          } else {
            await expect(page.getByRole('button', { name: 'Toggle thumb tracks' })).toHaveAttribute(
              'aria-expanded',
              'false',
            )
          }
        }

        await expect(selectedInstance).toHaveText(selected)
        expect(
          await application(page).evaluate(() => JSON.stringify(window.__LIVA_EDITOR__!.draft)),
        ).toBe(draft)
        await expect(page.locator('iframe')).toHaveCount(1)
        expect(await page.evaluate(() => document.documentElement.dataset.hmrDocument)).toBe(
          'original',
        )

        expect(errors).toEqual([])
      },
    )
  }
})

test('previews an unsaved spring in a tween-only Motion and restores live playback', async ({
  page,
}) => {
  const original = await readFile(file, 'utf8')

  await open(page, true)
  const first = application(page).getByRole('button', { name: 'First', exact: true })
  await expect(first).toHaveCSS('background-color', 'rgb(255, 0, 0)')

  await track(page, 'box', 'background-color')
  await page.getByLabel('Timing mode').selectOption('spring-duration')
  await page.getByLabel('Track duration').fill('400')
  await page.getByRole('button', { name: 'Apply timing', exact: true }).click()

  await expectMessage(page, 'Previewing')
  await seek(page, 160)
  const preview = await application(page).evaluate(() =>
    document.getAnimations().map((animation) => animation.effect?.getTiming()),
  )

  expect(preview).toEqual([
    expect.objectContaining({ duration: 400, easing: expect.stringMatching(/^linear\(/) }),
  ])
  await expect(first).not.toHaveCSS('background-color', 'rgb(255, 0, 0)')
  expect(await readFile(file, 'utf8')).toBe(original)

  await page.getByRole('button', { name: 'End preview', exact: true }).click()

  await expect.poll(() => application(page).evaluate(() => document.getAnimations().length)).toBe(0)
  await expect(first).toHaveCSS('background-color', 'rgb(255, 0, 0)')

  // Vue flushes the click update before this later listener. The tween can finish
  // and be removed before the next animation frame.
  const live = await first.evaluateHandle((element) => {
    const result: { timing?: EffectTiming } = {}
    element.addEventListener(
      'click',
      () => {
        result.timing = element.getAnimations()[0]?.effect?.getTiming()
      },
      { once: true },
    )

    return result
  })

  try {
    await first.click()
    expect(await live.jsonValue()).toMatchObject({
      timing: { duration: 50, easing: 'linear' },
    })
  } finally {
    await live.dispose()
  }

  await expect(first).toHaveCSS('background-color', 'rgb(0, 0, 255)')
})
