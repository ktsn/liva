import { application, openEditor } from './editor-page.ts'
import { expect, test, type Locator, type Page } from '@playwright/test'

const base = 'http://127.0.0.1:4180'

async function expectBrowserScale(button: Locator) {
  const expected = await button.evaluate((element) =>
    element.matches(':disabled')
      ? '1'
      : element.matches(':active')
        ? '0.94'
        : element.matches(':hover')
          ? '1.08'
          : '1',
  )

  await expect(button).toHaveCSS('scale', expected)
}

test.describe('interactive button', () => {
  test('composes selected color with browser hover and active scale', async ({ page }) => {
    await page.goto(`${base}/interactive-button`)

    const button = page.getByTestId('interactive-button')

    await button.click()

    await expect(button).toHaveAttribute('aria-pressed', 'true')
    await expect(button).toHaveCSS('background-color', 'rgb(100, 198, 158)')
    await expectBrowserScale(button)

    await page.mouse.down()

    await expectBrowserScale(button)
    await expect(button).toHaveCSS('background-color', 'rgb(100, 198, 158)')

    await page.mouse.move(0, 0)
    await page.mouse.up()

    await expectBrowserScale(button)
    await expect(button).toHaveAttribute('aria-pressed', 'true')
    await expect(button).toHaveCSS('background-color', 'rgb(100, 198, 158)')
  })

  for (const key of ['Space', 'Enter']) {
    test(`uses native ${key} activation and browser active matching`, async ({ page }) => {
      await page.goto(`${base}/interactive-button`)

      const button = page.getByTestId('interactive-button')

      await button.focus()
      await page.keyboard.down(key)

      await expectBrowserScale(button)
      expect(await button.evaluate((element) => element.matches(':focus-visible'))).toBe(true)
      await expect(button).toHaveCSS('box-shadow', 'rgb(22, 121, 91) 0px 0px 0px 4px')

      await page.keyboard.up(key)

      await expect(button).toHaveAttribute('aria-pressed', 'true')
      await expectBrowserScale(button)
    })
  }

  test('suppresses disabled activation and keeps selection when re-enabled', async ({ page }) => {
    await page.goto(`${base}/interactive-button`)

    const button = page.getByTestId('interactive-button')
    const disabled = page.getByRole('checkbox', { name: 'Disable button' })

    await button.click()
    await disabled.check()

    await expect(button).toBeDisabled()

    await button.hover({ force: true })
    await page.mouse.down()
    await page.mouse.up()
    await button.evaluate((element) => {
      if (!(element instanceof HTMLButtonElement)) {
        throw new Error('Unexpected control element')
      }

      element.click()
    })
    await button.focus()

    await expect(button).not.toBeFocused()

    await expect(button).toHaveAttribute('aria-pressed', 'true')
    await expect(button).toHaveCSS('scale', '1')
    await expect(button).toHaveCSS('background-color', 'rgb(211, 216, 213)')

    await disabled.uncheck()

    await expect(button).toBeEnabled()
    await expect(button).toHaveAttribute('aria-pressed', 'true')
    await expect(button).toHaveCSS('background-color', 'rgb(100, 198, 158)')

    await button.focus()
    await page.keyboard.press('Space')

    await expect(button).toHaveAttribute('aria-pressed', 'false')
  })

  test('clears an active press when disabled and settles interrupted animations', async ({
    page,
  }) => {
    await page.goto(`${base}/interactive-button`)

    const button = page.getByTestId('interactive-button')
    const disabled = page.getByRole('checkbox', { name: 'Disable button' })

    await button.hover()
    await page.mouse.down()

    await expectBrowserScale(button)

    // Toggle the separate native control while the pointer is still held on the button.
    await disabled.evaluate((element) => {
      if (!(element instanceof HTMLInputElement)) {
        throw new Error('Unexpected control element')
      }

      element.click()
    })

    await expect(button).toBeDisabled()
    await expect(button).toHaveCSS('scale', '1')

    await page.mouse.up()

    await expect(button).toHaveAttribute('aria-pressed', 'false')

    await disabled.uncheck()
    await expect(button).toBeEnabled()

    // Hold the hover tween before a slow round trip to Playwright can let it finish.
    const hover = await button.evaluateHandle((element) => {
      const sample: { animation?: Animation; outcome?: Promise<string> } = {}

      element.addEventListener(
        'pointerover',
        () => {
          requestAnimationFrame(() => {
            for (const animation of element.getAnimations()) {
              const effect = animation.effect
              if (
                effect instanceof KeyframeEffect &&
                effect.getKeyframes()[0].scale !== undefined
              ) {
                animation.pause()
                animation.currentTime = Number(effect.getTiming().duration) / 2
                sample.animation = animation
                sample.outcome = animation.finished.then(
                  () => 'finished',
                  (error) => error.name,
                )
              }
            }
          })
        },
        { once: true },
      )

      return sample
    })
    await button.hover()

    const entry = await button.evaluate(async (element, sample) => {
      await new Promise(requestAnimationFrame)

      return {
        scale: parseFloat(getComputedStyle(element).scale),
        paused: sample.animation?.playState === 'paused',
      }
    }, hover)

    expect(entry.paused).toBe(true)
    expect(entry.scale).toBeGreaterThan(1)
    expect(entry.scale).toBeLessThan(1.08)

    await page.mouse.move(0, 0)

    await expect(button).toHaveCSS('scale', '1')
    await expect.poll(() => button.evaluate((element) => element.getAnimations().length)).toBe(0)
    expect(await hover.evaluate(({ outcome }) => outcome)).toBe('AbortError')
  })
})

test('toggle reactive animation retargets from its displayed midpoint', async ({ page }) => {
  await page.goto(`${base}/toggle`)
  const button = page.getByRole('switch', { name: 'Notifications', exact: true })
  const thumb = button.locator('span')

  // Either spring can finish before Playwright returns from the click.
  const movement = await thumb.evaluateHandle((element) => {
    const sample: { opening?: Animation; start?: ComputedKeyframe['translate'] } = {}
    const observer = new MutationObserver(() => {
      const [spring] = element.getAnimations()
      if (!spring) {
        return
      }

      if (!sample.opening) {
        spring.pause()
        spring.currentTime = 50
        sample.opening = spring
        return
      }

      observer.disconnect()
      if (spring !== sample.opening && spring.effect instanceof KeyframeEffect) {
        sample.start = spring.effect.getKeyframes()[0].translate
      }
    })

    observer.observe(element.parentElement!, { attributeFilter: ['aria-checked'] })
    return sample
  })

  await button.click()

  expect(await movement.evaluate(({ opening }) => opening?.currentTime)).toBe(50)
  const before = await thumb.evaluate((element) => getComputedStyle(element).translate)
  expect(parseFloat(before)).toBeGreaterThan(0)
  expect(parseFloat(before)).toBeLessThan(24)

  await button.click()

  const start = await movement.evaluate((sample) => sample.start)
  expect(start).toBe(before)

  await expect(thumb).toHaveCSS('translate', '0px')
})

const requestDuration = 800
const feedbackDuration = 1500

async function openSubmit(page: Page) {
  // Hold Vue's request and Liva's deadline while native animations settle.
  const start = Date.UTC(2026, 0, 1)
  await page.clock.install({ time: start - 60_000 })
  await page.goto(`${base}/async-submit`)
  await page.clock.pauseAt(start)

  return page.getByTestId('submit')
}

test('async submit advances its local machine while Vue owns completion', async ({ page }) => {
  const button = await openSubmit(page)

  await button.click()

  await expect(button).toBeDisabled()
  await expect(page.getByRole('status')).toHaveText('Saving…')

  await page.clock.runFor(requestDuration)
  await expect(page.getByRole('status')).toHaveText('Saved')
  await expect(button).toBeEnabled()
  await expect(button).toHaveCSS('background-color', 'rgb(100, 198, 158)')
  await expect(button).toHaveCSS('scale', '1')

  await button.click()

  await expect(button).toBeDisabled()
})

test('async submit expires successful feedback and allows another request', async ({ page }) => {
  const button = await openSubmit(page)

  await button.click()

  await page.clock.runFor(requestDuration)
  await page.clock.runFor(feedbackDuration - 1)
  await expect(button).toHaveCSS('background-color', 'rgb(100, 198, 158)')

  await page.clock.runFor(1)
  await expect(button).toHaveCSS('background-color', 'rgb(217, 243, 232)')

  await button.click()

  await expect(button).toBeDisabled()
  await expect(page.getByRole('status')).toHaveText('Saving…')
})

test('async submit expires error feedback and supports retry', async ({ page }) => {
  const button = await openSubmit(page)
  await page.getByTestId('submit-outcome').selectOption('error')

  await button.click()

  await page.clock.runFor(requestDuration)
  await expect(page.getByRole('status')).toHaveText('Request failed')

  await page.clock.runFor(feedbackDuration - 1)
  await expect(button).toHaveCSS('background-color', 'rgb(240, 163, 163)')

  await page.clock.runFor(1)
  await expect(button).toHaveCSS('background-color', 'rgb(217, 243, 232)')

  await page.getByTestId('submit-outcome').selectOption('success')
  await button.click()

  await page.clock.runFor(requestDuration)
  await expect(page.getByRole('status')).toHaveText('Saved')
})

test('composition selectors preview independently and restore application presentation', async ({
  page,
}) => {
  await openEditor(page, '/toggle')
  const button = application(page).getByRole('switch', { name: 'Notifications', exact: true })

  await expect(page.getByRole('button', { name: 'Set start' })).toContainText('base')
  await expect(page.getByRole('button', { name: 'Enable selection' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeEnabled()
  await expect(page.getByRole('button', { name: 'Save to source' })).toBeDisabled()

  await page.getByRole('button', { name: 'Play', exact: true }).click()

  // Play is also visible while the editor prepares the preview.
  await expect(page.getByLabel('Playback time')).toHaveText(/^([1-9]\d*) \/ \1 ms$/)
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible()

  await expect(button).toHaveAttribute('aria-checked', 'false')
  await expect(button).toHaveCSS('background-color', 'rgb(52, 178, 123)')

  await page.getByRole('button', { name: 'End preview', exact: true }).click()

  await expect(button).toHaveCSS('background-color', 'rgb(136, 136, 136)')

  await button.click()

  await expect(button).toHaveAttribute('aria-checked', 'true')
  await expect(button).toHaveCSS('background-color', 'rgb(52, 178, 123)')
})

test('holds the hovered start while moving to the graph and follows the app again on request', async ({
  page,
}) => {
  await page.setViewportSize({ width: 800, height: 600 })
  await openEditor(page, '/interactive-button')
  const start = page.getByRole('button', { name: 'Set start' })
  const button = application(page).getByTestId('interactive-button')

  await expect(start).toBeVisible()
  await button.hover()
  await expect(start).toContainText('hover')
  const chip = page.getByRole('button', { name: 'Disable hover' })
  await chip.hover()
  const follow = page.getByRole('button', { name: 'Follow app' })
  await expect(follow).toBeVisible()
  await expect(start).toContainText('hover')

  await chip.press('Enter')
  const graph = page.getByRole('region', { name: 'Choose destination graph' })
  await expect(graph).toBeFocused()
  const hover = graph.getByRole('button', { name: 'hover On', exact: true })
  const position = await hover.evaluate(nodePosition)
  await graph.getByRole('button', { name: 'hover → press' }).click()
  await expect(graph).toBeHidden()

  await page.getByRole('button', { name: 'Set end state' }).click()
  const end = page.getByRole('region', { name: 'Set end state graph' })
  expect(
    await end.getByRole('button', { name: 'hover On', exact: true }).evaluate(nodePosition),
  ).toEqual(position)
  await page.keyboard.press('Escape')
  await expect(end).toBeHidden()
  await expect(page.getByRole('button', { name: 'hover → press' })).toBeVisible()

  await follow.click()
  await expect(follow).toBeHidden()
  await expect(start).not.toContainText('hover')
  await button.click()
  await expect(start).toContainText('selected')
})

function nodePosition(node: HTMLElement) {
  return [node.offsetLeft, node.offsetTop, node.offsetWidth, node.offsetHeight]
}

test('uses one scroll area for all motion buttons and anchors each transition graph to its trigger', async ({
  page,
}) => {
  await page.setViewportSize({ width: 760, height: 460 })
  await openEditor(page, '/layout-animation')
  const list = page.getByRole('list', { name: 'Preview instance' })
  await expect(list.getByRole('button')).toHaveCount(4)
  const rows = list.getByRole('button', { name: / · topic(Order)?$/ })
  await expect(rows).toHaveCount(4)
  await expect(list).toHaveCSS('overflow-y', 'visible')
  const motions = page.getByTestId('motions')
  await expect.poll(() => motions.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true)

  await rows.nth(2).press('ArrowDown')
  await expect(rows.last()).toBeFocused()
  await page.keyboard.press('Space')
  await expect(list.getByRole('button', { pressed: true })).toHaveCount(1)
  await expect(list.getByRole('button', { name: /topicOrder$/, pressed: true })).toContainText(
    'topicOrder',
  )

  await expect
    .poll(() =>
      application(page).evaluate(() => window.__LIVA_EDITOR__!.inspection?.definition.name),
    )
    .toBe('topicOrder')

  await openEditor(page, '/interactive-button')
  await page.getByRole('button', { name: '＋ Add change' }).click()
  await page.getByRole('button', { name: 'selected On', exact: true }).click()
  const graph = page.getByRole('region', { name: / graph$/ })
  for (const name of ['Enable hover', 'Enable selected', '＋ Add change', 'Set end state']) {
    const trigger = page.getByRole('button', { name, exact: true })
    await trigger.press('Enter')
    await expect(graph).toBeFocused()
    await expect
      .poll(async () => {
        const anchor = await trigger.boundingBox()
        const panel = await graph.boundingBox()
        return (
          panel &&
          anchor &&
          panel.y >= 0 &&
          panel.y + panel.height <= 460 &&
          (panel.y + panel.height <= anchor.y || panel.y >= anchor.y + anchor.height) &&
          panel.x <= anchor.x &&
          panel.x + panel.width >= anchor.x + anchor.width &&
          panel.x + panel.width <= 760
        )
      })
      .toBe(true)
    await page.keyboard.press('Escape')
    await expect(trigger).toBeFocused()
  }

  const add = page.getByRole('button', { name: '＋ Add change' })
  const end = page.getByRole('button', { name: 'Set end state' })
  await add.click()
  await end.click()
  await expect(graph).toHaveAccessibleName('Set end state graph')

  await page.setViewportSize({ width: 360, height: 320 })
  await expect
    .poll(async () => {
      const panel = await graph.boundingBox()
      const trigger = await end.boundingBox()
      return (
        panel &&
        trigger &&
        panel.x === (360 - panel.width) / 2 &&
        panel.y >= 0 &&
        panel.y + panel.height <= trigger.y
      )
    })
    .toBe(true)

  const last = graph.getByRole('button', { name: 'disabled On', exact: true })
  await last.click()
  await expect(last).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('Escape')
  await expect(end).toBeFocused()

  await add.press('Enter')
  await expect(graph.getByRole('button', { name: 'base On', exact: true })).toBeInViewport()
})
