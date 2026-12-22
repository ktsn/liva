import { test, expect, type Page } from '@playwright/test'
import { chooseDeclaration, application } from './editor-page.ts'

const url = 'http://127.0.0.1:4180/__liva/?url=/tests/pulse-toggle.html'

async function size(page: Page) {
  return application(page).evaluate(() => [innerWidth, innerHeight])
}

async function drag(page: Page, name: string, x: number, y: number) {
  const handle = page.getByRole('button', { name: 'Resize ' + name, exact: true })
  const box = await handle.boundingBox()

  if (!box) {
    throw new Error('Resize handle is missing')
  }

  const left = box.x + box.width / 2
  const top = box.y + box.height / 2
  await page.mouse.move(left, top)
  await page.mouse.down()
  await page.mouse.move(left + x, top + y, { steps: 5 })
}

test.beforeEach(async ({ page }) => {
  await page.goto(url)
  await expect(page.getByLabel('Playhead')).toBeVisible()
})

test('resizes the actual viewport during scaled dragging and restores the workspace', async ({
  page,
}) => {
  const frame = application(page)
  const mode = page.getByLabel('Viewport mode')
  const zoom = page.getByLabel('Viewport zoom')
  const initial = await size(page)
  await drag(page, 'inspector', -50, 0)
  await page.mouse.up()
  await drag(page, 'timeline', 0, -20)
  await page.mouse.up()

  await expect.poll(() => size(page)).toEqual([initial[0] - 50, initial[1] - 20])
  await mode.selectOption({ label: '390 × 844' })
  await zoom.selectOption({ label: '50%' })
  await expect.poll(() => size(page)).toEqual([390, 844])
  await frame.evaluate(() => {
    document.body.dataset.session = 'original'
  })

  await drag(page, 'viewport width', 40, 0)
  await expect.poll(() => size(page)).toEqual([470, 844])
  expect(await frame.evaluate(() => matchMedia('(min-width: 450px)').matches)).toBe(true)
  await page.mouse.up()

  const height = page.getByRole('spinbutton', { name: 'Viewport height', exact: true })
  await height.fill('390')
  await height.press('Tab')
  await expect.poll(() => size(page)).toEqual([470, 390])
  expect(await frame.evaluate(() => document.body.dataset.session)).toBe('original')

  await page.reload()
  await expect(page.getByLabel('Playhead')).toBeVisible()
  await expect.poll(() => size(page)).toEqual([470, 390])
  await expect(zoom).toHaveValue('50')
  await mode.selectOption('responsive')
  await expect.poll(() => size(page)).toEqual([initial[0] - 50, initial[1] - 20])
})

test('zoom and fixed panel changes leave playback running while a real resize pauses and reseeks', async ({
  page,
}) => {
  const scaleDuration = 3000

  await page.getByLabel('Viewport mode').selectOption('fixed')
  await chooseDeclaration(page, 'toggle')
  await page.getByRole('button', { name: 'Toggle thumb tracks' }).click()
  await page.getByRole('button', { name: 'Select thumb.scale', exact: true }).click()
  await page.getByLabel('Track duration', { exact: true }).fill(String(scaleDuration))
  await page.getByRole('button', { name: 'Apply timing', exact: true }).click()
  await page.getByRole('button', { name: 'Loop' }).click()

  // Keep the resize away from the loop boundary, where zero is a valid position.
  const start = Date.UTC(2026, 0, 1)
  await page.clock.install({ time: start - 60_000 })
  await page.clock.pauseAt(start)
  await page.getByRole('button', { name: 'Play', exact: true }).click()
  await page.clock.runFor(400)

  const head = page.getByLabel('Playhead')
  await expect(head).not.toHaveValue('0')
  const preview = application(page).getByRole('switch', { name: 'Notifications', exact: true })
  const thumb = preview.getByTestId('thumb')
  // Shorter tracks can leave getAnimations() and reappear as the playhead loops.
  // The edited scale track spans the entire loop.
  const effects = await thumb.evaluateHandle(
    (element, duration) =>
      element
        .getAnimations()
        .filter((animation) => animation.effect?.getTiming().duration === duration),
    scaleDuration,
  )
  expect(await effects.evaluate((animations) => animations.length)).toBeGreaterThan(0)

  async function expectPreservedEffects() {
    expect(
      await thumb.evaluate((element, previous) => {
        const current = element.getAnimations()
        return previous.every((effect) => current.includes(effect))
      }, effects),
    ).toBe(true)
  }

  const before = await head.inputValue()
  await page.getByLabel('Viewport zoom').selectOption({ label: '200%' })
  await expectPreservedEffects()

  await drag(page, 'inspector', -30, 0)
  await page.mouse.up()
  await page.clock.runFor(400)
  await expect(head).not.toHaveValue(before)
  await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible()
  await expectPreservedEffects()

  const width = page.getByLabel('Viewport width', { exact: true })
  const playingPosition = await head.inputValue()
  await width.fill('400')
  await width.press('Enter')
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible()
  const position = await head.inputValue()
  expect((await size(page))[0]).toBe(400)
  expect(Number(position)).toBeGreaterThan(0)
  expect(position).toBe(playingPosition)
  await expect(page.getByLabel('Track duration', { exact: true })).toHaveValue(
    String(scaleDuration),
  )
  await expect
    .poll(() =>
      thumb.evaluate(
        (element, { previous, duration }) => {
          const current = element.getAnimations()
          return (
            current.some((animation) => animation.effect?.getTiming().duration === duration) &&
            previous.every((effect) => !current.includes(effect))
          )
        },
        { previous: effects, duration: scaleDuration },
      ),
    )
    .toBe(true)
  const times = await preview.evaluate((toggle) =>
    toggle.getAnimations({ subtree: true }).map((effect) => Number(effect.currentTime)),
  )
  expect(times.length).toBeGreaterThan(0)

  for (const time of times) {
    expect(Math.abs(time - Number(position))).toBeLessThanOrEqual(1)
  }
})

test('centers Fit without enlarging and keeps each edge reachable at 200%', async ({ page }) => {
  const initial = await size(page)
  await page.setViewportSize({ width: 960, height: 640 })
  await expect.poll(() => size(page)).toEqual([initial[0] - 320, initial[1] - 80])
  const frame = page.locator('iframe')
  const scroll = page.getByTestId('preview-scroll')
  const width = page.getByLabel('Viewport width', { exact: true })
  const height = page.getByLabel('Viewport height', { exact: true })

  await width.fill('240')
  await width.press('Enter')
  await height.fill('140')
  await height.press('Enter')
  await expect.poll(() => size(page)).toEqual([240, 140])
  const box = await frame.boundingBox()
  const bounds = await scroll.boundingBox()

  if (!box || !bounds) {
    throw new Error('Missing preview')
  }

  expect(box.width).toBe(240)
  expect(box.height).toBe(140)
  expect(box.x + box.width / 2).toBeCloseTo(bounds.x + bounds.width / 2, 0)
  expect(box.y + box.height / 2).toBeCloseTo(bounds.y + bounds.height / 2, 0)

  await page.getByLabel('Viewport mode').selectOption({ label: '1440 × 900' })
  await expect.poll(() => size(page)).toEqual([1440, 900])
  await expect(frame).toBeInViewport({ ratio: 1 })

  await page.getByLabel('Viewport zoom').selectOption({ label: '200%' })
  const start = await frame.boundingBox()

  if (!start) {
    throw new Error('Missing zoomed frame')
  }

  expect(start.width).toBe(2880)
  expect(start.height).toBe(1800)
  expect(start.x).toBeGreaterThanOrEqual(bounds.x)
  expect(start.y).toBeGreaterThanOrEqual(bounds.y)

  await scroll.evaluate((element) => element.scrollTo(element.scrollWidth, element.scrollHeight))
  const end = await frame.boundingBox()

  if (!end) {
    throw new Error('Missing scrolled frame')
  }

  expect(end.x + end.width).toBeLessThanOrEqual(bounds.x + bounds.width)
  expect(end.y + end.height).toBeLessThanOrEqual(bounds.y + bounds.height)
  expect(await size(page)).toEqual([1440, 900])
})

test('recaptures the bottom sheet after the application measures its new frame', async ({
  page,
}) => {
  const address = page.getByLabel('Application URL')
  await address.fill('/bottom-sheet')
  await address.press('Enter')
  const frame = application(page)
  await frame.waitForURL('**/bottom-sheet')
  const sheet = frame.getByTestId('sheet-frame')

  await page.getByLabel('Viewport mode').selectOption({ label: '390 × 844' })
  await expect(sheet).toBeVisible()
  await expect.poll(() => size(page)).toEqual([390, 844])
  // Recapture the current half snap without applying a destination snap to the demo's observer.
  await page.getByRole('button', { name: 'Remove position' }).click()
  await page.getByRole('button', { name: 'To start' }).click()
  await expect.poll(() => frame.evaluate(() => window.__LIVA_EDITOR__!.previewActive)).toBe(true)

  const before = await sheet.evaluate((el) => el.clientHeight)
  const width = page.getByLabel('Viewport width', { exact: true })
  await width.fill('320')
  await width.press('Enter')

  await expect.poll(() => sheet.evaluate((el) => el.clientHeight)).toBeLessThan(before)
  // The demo's half snap is defined in CSS pixels. Computed insets may round to whole pixels.
  await expect
    .poll(() =>
      sheet.evaluate((el) => {
        const panel = el.querySelector('section')!
        return Math.abs(
          parseFloat(getComputedStyle(panel).insetBlockStart) -
            el.getBoundingClientRect().height / 2,
        )
      }),
    )
    .toBeLessThan(1)
  expect(await frame.evaluate(() => window.__LIVA_EDITOR__!.previewActive)).toBe(true)

  await frame.getByRole('link', { name: 'Toggle', exact: true }).click()
  await expect(address).toHaveValue('/toggle')
  await expect.poll(() => size(page)).toEqual([320, 844])
  const toggle = frame.getByRole('switch', { name: 'Notifications', exact: true })
  await expect(toggle).toHaveAttribute('aria-checked', 'false')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-checked', 'true')
})

test('keeps unapplied inspector edits while resizing', async ({ page }) => {
  await chooseDeclaration(page, 'toggle')
  await page.getByRole('button', { name: 'Toggle thumb tracks' }).click()
  await page.getByRole('button', { name: 'thumb.scale 40%', exact: true }).click()
  const value = page.getByLabel('Keyframe source value', { exact: true })
  await value.fill('1.75')
  const duration = page.getByLabel('Track duration', { exact: true })
  await duration.fill('456')

  await page.getByLabel('Viewport mode').selectOption({ label: '390 × 844' })
  await expect.poll(() => size(page)).toEqual([390, 844])

  // The new dimensions are observable before the iframe delivers resize and refreshes the inspector.
  await application(page).evaluate(() => new Promise(requestAnimationFrame))

  await expect(duration).toHaveValue('456')
  await expect(value).toHaveValue('1.75')

  await page.getByRole('button', { name: 'Apply keyframe', exact: true }).click()

  await expect
    .poll(() => application(page).evaluate(() => window.__LIVA_EDITOR__!.draft))
    .toContainEqual(expect.objectContaining({ value: '1.75' }))
})
