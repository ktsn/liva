import { expect, test, type Frame, type Locator, type Page } from '@playwright/test'
import { application, openEditor, setPlayhead } from './editor-page.ts'

function history(page: Page) {
  return page.getByRole('region', { name: 'History' })
}

test('records actual transitions independently, previews live and releases history', async ({
  page,
}) => {
  await openEditor(page, '/toggle')
  const app = application(page)
  const toggle = app.getByRole('switch', { name: 'Notifications' })
  const rows = history(page).getByRole('button', { name: 'toggle toggle', exact: true })

  const appearance = page.getByText('Current appearance', { exact: true })
  await expect(appearance).toBeVisible()
  await expect(history(page)).toBeVisible()
  expect((await history(page).boundingBox())!.y).toBeGreaterThan(
    (await appearance.boundingBox())!.y,
  )
  await expect(history(page).getByRole('searchbox')).toHaveCount(0)
  await expect(history(page).getByRole('button')).toHaveCount(0)
  await expect(history(page)).toHaveText('History')

  await toggle.click()
  await expect(rows).toHaveCount(1)
  await toggle.click()
  await expect(rows).toHaveCount(2)
  await rows.first().click()
  await expect(page.getByRole('timer')).toBeVisible()
  await expect(history(page).getByRole('button')).toHaveCount(2)
  await setPlayhead(page, 0)
  await expect
    .poll(() =>
      toggle.evaluate((element) =>
        element.getAnimations().some((animation) => animation.playState === 'paused'),
      ),
    )
    .toBe(true)
  await expect(rows).toHaveCount(2)

  await rows.first().click()
  await expect(rows).toHaveCount(2)
  await expect(toggle).toHaveAttribute('aria-checked', 'false')
  await expect.poll(() => toggle.evaluate((element) => element.getAnimations().length)).toBe(0)
})

test('keeps the consumer name and playable history after the child component unmounts', async ({
  page,
}) => {
  await openEditor(page, '/tests/editor-history.html')
  const app = application(page)
  const row = history(page).getByRole('button', { name: 'parameters EditorHistory', exact: true })
  await expect(row).toBeVisible()
  await app.getByRole('button', { name: 'Toggle component' }).click()
  await expect(app.locator('#parameter-binding')).toHaveCount(0)

  await using snapshot = await selectHistoryRow(app, row)
  await expect(page.getByRole('timer')).toContainText('100 ms')
  await setPlayhead(page, 50)
  await expect(app.locator('body > [inert]')).toHaveCount(1)
  await expect(row).toHaveAttribute('aria-pressed', 'true')

  await expect
    .poll(() =>
      snapshot.evaluate((root) =>
        root.getAnimations().map(({ effect, currentTime, playState }) => {
          if (!(effect instanceof KeyframeEffect) || !effect.target) {
            throw new Error('Expected a reconstructed enter target')
          }

          const element = effect.target
          const opacity = Number(getComputedStyle(element).opacity)
          return {
            text: element.textContent?.trim(),
            visible: element.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
            fadingIn: opacity > 0 && opacity < 1,
            currentTime,
            playState,
          }
        }),
      ),
    )
    .toEqual([
      { text: 'Parameters', visible: true, fadingIn: true, currentTime: 50, playState: 'paused' },
    ])
})

test('replays a removed leave without recreating controls or recording playback', async ({
  page,
}) => {
  await openEditor(page, '/tests/editor-history.html')
  const app = application(page)
  const root = app.locator('#motion-root')
  const rows = history(page).getByRole('button', { name: 'nested EditorHistory', exact: true })
  await expect(root).toBeVisible()

  const original = await root.evaluate((element) => {
    element.setAttribute('style', 'width: 100px; translate: 60vw 12px')
    const field = document.createElement('textarea')
    field.textContent = 'sensitive test input'
    const custom = document.createElement('history-probe')
    custom.textContent = 'custom content'
    const output = document.createElement('output')
    output.value = 'sensitive form result'
    element.append(field, custom, output)
    document.body.style.setProperty('--api-key', 'example-key')
    document.body.style.setProperty('--secret', 'example-secret')
    document.body.style.setProperty('--alias', 'var(--secret)')
    element.setAttribute('onfocus', 'throw new Error("event attribute")')
    const { left, top } = element.getBoundingClientRect()
    return { left, top }
  })
  await app.locator('#root-toggle').click()
  await expect(root).toHaveCount(0)
  await expect(rows).toHaveCount(1)
  const data = await app.evaluate(() => JSON.stringify(window.__LIVA_EDITOR__!.history))
  expect(data).not.toMatch(
    /sensitive test input|custom content|event attribute|sensitive form result|example-key|example-secret/,
  )

  await using snapshot = await selectHistoryRow(app, rows)
  await expect(page.getByRole('timer')).toContainText('400 ms')

  await setPlayhead(page, 200)
  const overlay = app.locator('body > [inert][aria-hidden=true]')
  await expect(overlay).toHaveCount(1)
  const playback = () =>
    snapshot.evaluate((shadow) =>
      shadow.getAnimations().map(({ playState, currentTime }) => ({ playState, currentTime })),
    )
  await expect.poll(playback).toEqual([{ playState: 'paused', currentTime: 200 }])

  const restored = await snapshot.evaluate((shadow) => {
    const restoredRoot = shadow.firstElementChild
    if (!restoredRoot) {
      throw new Error('Missing restored motion root')
    }

    const { left, top } = restoredRoot.getBoundingClientRect()
    return { left, top }
  })
  expect(restored.left).toBeCloseTo(original.left, 1)
  expect(restored.top).toBeCloseTo(original.top, 1)
  await expect(root).toHaveCount(0)

  await page.getByRole('button', { name: 'To start' }).click()
  await expect.poll(playback).toEqual([{ playState: 'paused', currentTime: 0 }])
  await expect(rows).toHaveCount(1)

  // Detached targets can disappear from getAnimations() even without cancellation.
  await using animations = await snapshot.evaluateHandle((shadow) => shadow.getAnimations())
  await app.locator('#root-toggle').click()
  await expect(overlay).toHaveCount(0)
  await expect(root).toBeVisible()
  expect(
    await animations.evaluate((effects) =>
      effects.map(({ playState, currentTime }) => ({ playState, currentTime })),
    ),
  ).toEqual([{ playState: 'idle', currentTime: null }])
})

test('isolates a repeated leave and excludes private targets', async ({ page }) => {
  await openEditor(page, '/tests/editor-history.html')
  const app = application(page)
  const rows = history(page).getByRole('button', { name: 'panel EditorHistory', exact: true })
  await app.locator('#repeated-1').evaluate((element) => element.setAttribute('data-private', ''))
  await app.locator('#remove').click()
  await expect(app.locator('#repeated-1')).toHaveCount(0)
  await expect(rows).toHaveCount(0)

  await app.locator('#remove').click()
  await expect(app.locator('#repeated-2')).toHaveCount(0)
  await rows.click()
  await expect(page.getByRole('timer')).toContainText('300 ms')
  await expect(page.getByRole('button', { name: /^Toggle .* tracks$/ })).toHaveCount(1)
  await setPlayhead(page, 150)
  await expect(app.locator('body > [inert]')).toHaveCount(1)
  await expect(app.locator('#secondary')).toHaveCSS('opacity', '1')
  await rows.click()
  await expect(app.locator('body > [inert]')).toHaveCount(0)
})

test('keeps an edited selection within the last fifty slots during a burst', async ({ page }) => {
  await openEditor(page, '/toggle')
  const app = application(page)
  const toggle = app.getByRole('switch', { name: 'Notifications' })
  const rows = history(page).getByRole('button', { name: 'toggle toggle', exact: true })
  await toggle.click()
  await rows.first().click()
  await page.getByRole('button', { name: 'Toggle track tracks' }).click()
  await page.getByRole('button', { name: 'Select track.background-color' }).click()
  await page.getByLabel('Track duration').fill('675')
  await page.getByRole('button', { name: 'Apply timing' }).click()
  await expect(page.getByRole('button', { name: 'Save to source' })).toBeEnabled()

  await expect.poll(() => app.evaluate(() => window.__LIVA_EDITOR__!.previewActive)).toBe(true)

  await page.getByRole('button', { name: 'Pick motion' }).click()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('button', { name: 'Pick motion' })).toHaveAttribute(
    'aria-pressed',
    'false',
  )
  await expect(rows.first()).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('button', { name: 'Save to source' })).toBeEnabled()

  const burst = await toggle.evaluate(async (element) => {
    if (!(element instanceof HTMLElement)) {
      throw new Error('Missing toggle')
    }

    const editor = window.__LIVA_EDITOR__!
    const pinned = editor.historical?.id
    const starts: string[] = []

    for (let i = 0; i < 52; i++) {
      element.click()
      await new Promise(requestAnimationFrame)
      starts.unshift(editor.history[0].id)
    }

    return { pinned, starts, retained: editor.history.map((entry) => entry.id) }
  })

  expect(new Set([burst.pinned, ...burst.starts]).size).toBe(53)
  expect(burst.retained).toEqual([...burst.starts.slice(0, 49), burst.pinned])

  await expect(rows).toHaveCount(50)
  await expect(rows.last()).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('button', { name: 'Save to source' })).toBeEnabled()
  await page.reload()
  await expect(history(page)).toBeVisible()
  await expect(rows).toHaveCount(0)
})

async function selectHistoryRow(app: Frame, row: Locator) {
  // The reconstructed effects are inside a closed shadow tree created on selection.
  await using snapshot = await app.evaluateHandle(() => {
    // eslint-disable-next-line typescript/unbound-method -- Forward the original host and restore after selection.
    const attach = Element.prototype.attachShadow
    let root: ShadowRoot

    Element.prototype.attachShadow = function (options) {
      root = attach.call(this, options)
      return root
    }

    return {
      restore() {
        Element.prototype.attachShadow = attach
      },
      ready: () => !!root,
      root: () => root,
    }
  })

  try {
    await row.click()
    await expect(row).toHaveAttribute('aria-pressed', 'true')
    await expect.poll(() => snapshot.evaluate((capture) => capture.ready())).toBe(true)
    return await snapshot.evaluateHandle((capture) => capture.root())
  } finally {
    await snapshot.evaluate((capture) => capture.restore())
  }
}

test('restores leave targets hidden by v-show on the receiver or its ancestor', async ({
  page,
}) => {
  await openEditor(page, '/tests/editor-history.html')
  const app = application(page)
  await app.locator('#show').click()
  await expect(app.locator('#direct-visibility')).toBeHidden()
  await expect(app.locator('#visibility')).toBeHidden()

  const rows = history(page).getByRole('button', { name: 'panel EditorHistory', exact: true })
  await expect(rows).toHaveCount(2)

  const seen: string[] = []
  for (const row of await rows.all()) {
    await using snapshot = await selectHistoryRow(app, row)
    const target = page.getByRole('button', { name: /^Toggle .* tracks$/ })
    const label = (await target.getAttribute('aria-label')) ?? ''
    seen.push(label)

    await setPlayhead(page, 150)
    await expect(app.locator('body > [inert]')).toHaveCount(1)

    await expect
      .poll(() =>
        snapshot.evaluate((root) =>
          root.getAnimations().map(({ effect, currentTime, playState }) => {
            if (!(effect instanceof KeyframeEffect) || !effect.target) {
              throw new Error('Expected a reconstructed leave target')
            }

            const element = effect.target
            return {
              text: element.textContent?.trim(),
              visible: element.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
              opacity: Number(getComputedStyle(element).opacity),
              currentTime,
              playState,
            }
          }),
        ),
      )
      .toEqual([
        {
          text: label === 'Toggle directVisibility tracks' ? 'Direct visibility' : 'Visibility',
          visible: true,
          // The default ease curve has progressed about 80% halfway through the leave.
          opacity: expect.closeTo(0.198, 3),
          currentTime: 150,
          playState: 'paused',
        },
      ])

    await expect(app.locator('#direct-visibility')).toBeHidden()
    await expect(app.locator('#visibility')).toBeHidden()
    await row.click()
    await expect(app.locator('body > [inert]')).toHaveCount(0)
  }

  expect(seen.toSorted()).toEqual(['Toggle directVisibility tracks', 'Toggle visibility tracks'])
})

test('releases the previous history presentation when responsive CSS switches receivers', async ({
  page,
}) => {
  await openEditor(page, '/toggle')
  const app = application(page)
  const toggle = app.getByRole('switch', { name: 'Notifications' })
  const mode = page.getByLabel('Viewport mode')
  await mode.selectOption({ label: '768 × 1024' })
  await app.addStyleTag({
    content: '@media (max-width: 450px) { [role="switch"] { display: none !important } }',
  })
  await toggle.click()
  const row = history(page).getByRole('button', { name: 'toggle toggle', exact: true }).first()

  await using snapshot = await selectHistoryRow(app, row)

  await setPlayhead(page, 100)
  const overlay = app.locator('body > [inert]')
  // The role locator excludes the hidden control while the media query applies.
  const live = app.locator('[aria-label="Notifications"]')
  const pausedTimes = () =>
    live.evaluate((element, capture) => {
      // eslint-disable-next-line unicorn/consistent-function-scoping -- Playwright serializes this callback into the application frame.
      const times = (animations: Animation[]) => [
        ...new Set(
          animations
            .filter((effect) => effect.playState === 'paused')
            .map((effect) => effect.currentTime),
        ),
      ]

      return {
        live: times(element.getAnimations({ subtree: true })),
        reconstructed: times(capture.getAnimations()),
      }
    }, snapshot)

  const onLive = { live: [100], reconstructed: [] }
  const onSnapshot = { live: [], reconstructed: [100] }
  await expect.poll(pausedTimes).toEqual(onLive)

  await mode.selectOption({ label: '390 × 844' })
  await expect(overlay).toHaveCount(1)
  await expect.poll(pausedTimes).toEqual(onSnapshot)

  await mode.selectOption({ label: '768 × 1024' })
  await expect(overlay).toHaveCount(0)
  await expect.poll(pausedTimes).toEqual(onLive)

  await mode.selectOption({ label: '390 × 844' })
  await expect(overlay).toHaveCount(1)
  await expect.poll(pausedTimes).toEqual(onSnapshot)

  await row.click()
  await mode.selectOption({ label: '768 × 1024' })
  await expect(toggle).toBeVisible()
  await expect(overlay).toHaveCount(0)
  await expect.poll(pausedTimes).toEqual({ live: [], reconstructed: [] })
})

async function clickAndCheckAnimation(button: Locator, selector: string, pauseAt?: number) {
  // Vue flushes before the next native click listener. A Playwright round trip can outlast the effect.
  await using observation = await button.evaluateHandle(
    (element, options) => {
      const controller = new AbortController()
      const result = { controller, count: 0 }

      element.addEventListener(
        'click',
        () => {
          const animations = document.querySelector(options.selector)?.getAnimations() ?? []
          result.count = animations.length

          if (options.pauseAt !== undefined && animations.length === 1) {
            animations[0].pause()
            animations[0].currentTime = options.pauseAt
          }
        },
        { once: true, signal: controller.signal },
      )

      return result
    },
    { selector, pauseAt },
  )

  try {
    await button.click()
    expect(await observation.evaluate(({ count }) => count)).toBe(1)
  } finally {
    await observation.evaluate(({ controller }) => controller.abort())
  }
}

test('keeps ordinary timing when a state update interrupts an enter', async ({ page }) => {
  await openEditor(page, '/tests/editor-history.html')
  const app = application(page)

  await clickAndCheckAnimation(
    app.getByRole('button', { name: 'Start enter' }),
    '#enter-probe',
    400,
  )
  await expect(app.locator('#enter-probe')).toHaveCSS('scale', '0.7')
  await app.getByRole('button', { name: 'Interrupt enter' }).click()

  const rows = history(page).getByRole('button', {
    name: 'replaceEnter EditorHistory',
    exact: true,
  })
  await expect(rows).toHaveCount(2)
  await rows.first().click()
  await expect(page.getByRole('timer')).toContainText('300 ms')
  await setPlayhead(page, 0)
  await expect(app.locator('#enter-probe')).toHaveCSS('scale', '0.7')
})

test('does not retain initial values of sensitive custom properties', async ({ page }) => {
  await openEditor(page, '/tests/editor-history.html')
  const app = application(page)
  await app.locator('#fallback-probe').evaluate((element) => {
    element.style.setProperty('--offset幅', '3px')
    element.style.setProperty('--secret', 'unused-fallback')
    element.style.setProperty('--alias', 'var(--secret)')
  })
  await app.locator('#distance-child').evaluate((child) => {
    child.style.setProperty('--secret', 'unrelated-value')
    child.style.setProperty('--distance', 'var(--secret)')
  })

  await clickAndCheckAnimation(
    app.getByRole('button', { name: 'Change private value' }),
    '#private-probe',
  )

  await expect(
    history(page).getByRole('button', { name: 'privateValue EditorHistory', exact: true }),
  ).toHaveCount(0)
  await expect(
    history(page).getByRole('button', { name: 'distance EditorHistory', exact: true }),
  ).toHaveCount(1)

  const data = await app.evaluate(() => JSON.stringify(window.__LIVA_EDITOR__!.history))
  expect(data).toContain('--distance')
  expect(data).toContain('--offset幅')
  expect(data).not.toMatch(/98765|unrelated-value|unused-fallback/)
})
