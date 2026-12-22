import { expect, test, type Page } from '@playwright/test'
import { setGestureTime } from './gesture-time.ts'

const base = 'http://127.0.0.1:4180'
const names = ['Closed', 'Half', 'Expanded']

test.use({ viewport: { width: 1000, height: 1150 }, video: 'on' })

// Leave a rendered result in each recording before its context closes.
test.afterEach(async ({ page }) => {
  await page.waitForTimeout(250)
})

function sheetHandle(page: Page) {
  return page.getByRole('slider', { name: 'Sheet position' })
}

async function openSheet(page: Page) {
  const errors: string[] = []

  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error' || message.type() === 'warning') {
      errors.push(message.text())
    }
  })

  await page.goto(`${base}/bottom-sheet`)
  await expect(sheetHandle(page)).toHaveAttribute('aria-valuenow', '1')

  return errors
}

async function geometry(page: Page) {
  return page.getByTestId('sheet-frame').evaluate((frame) => {
    const bounds = frame.getBoundingClientRect()
    const sheet = frame.querySelector('[data-testid="bottom-sheet"]')!.getBoundingClientRect()

    return {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      sheetY: sheet.y - bounds.y,
    }
  })
}

async function expectSnap(page: Page, snap: number) {
  const handle = sheetHandle(page)

  await expect(handle).toHaveAttribute('aria-valuenow', String(snap))
  await expect(handle).toHaveAttribute('aria-valuetext', names[snap])
  // ResizeObserver and Vue deliver the new frame height asynchronously. Wait
  // for both the destination and animation completion.
  await expect
    .poll(async () => {
      const bounds = await geometry(page)
      const destination = [bounds.height - 56, bounds.height * 0.5, bounds.height * 0.1][snap]

      return Math.abs(bounds.sheetY - destination)
    })
    .toBeLessThan(0.75)
  await expect
    .poll(() =>
      page.getByTestId('bottom-sheet').evaluate((element) => element.getAnimations().length),
    )
    .toBe(0)
}

async function grab(page: Page) {
  const handle = sheetHandle(page)

  await handle.evaluate((element) => {
    element.removeAttribute('data-before-grab')
    element.removeAttribute('data-after-grab')
    element.removeAttribute('data-grab-active')

    element.addEventListener(
      'pointerdown',
      (event) => {
        if (!(event instanceof PointerEvent)) {
          throw new Error('Expected pointer input')
        }

        const sheet = element.closest('[data-testid="bottom-sheet"]')!

        element.setAttribute('data-pointer-id', String(event.pointerId))
        element.setAttribute('data-pointer-x', String(event.clientX))
        element.setAttribute('data-pointer-y', String(event.clientY))
        element.setAttribute('data-before-grab', getComputedStyle(sheet).insetBlockStart)
        element.setAttribute(
          'data-motion-active',
          String(sheet.getAnimations().some((animation) => animation.playState === 'running')),
        )
      },
      { once: true, capture: true },
    )

    // Liva's mounted bubble listener runs first. Native event dispatch may run
    // microtasks between listeners, so a capture-phase microtask is too early.
    element.addEventListener(
      'pointerdown',
      () => {
        const sheet = element.closest('[data-testid="bottom-sheet"]')!
        const frame = element.closest('[data-testid="sheet-frame"]')!

        element.setAttribute('data-after-grab', getComputedStyle(sheet).insetBlockStart)
        element.setAttribute(
          'data-grab-active',
          getComputedStyle(frame).getPropertyValue('--dragging').trim(),
        )
      },
      { once: true },
    )
  })

  // The demo fits in this viewport. Reading its current box must not wait for
  // stability: this helper also acquires a handle while its spring is running.
  const box = (await handle.boundingBox())!

  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()

  const acquired = await handle.evaluate((element) => {
    const before = element.getAttribute('data-before-grab')
    const after = element.getAttribute('data-after-grab')

    if (before === null || after === null) {
      throw new Error('Pointer did not acquire the moving handle')
    }

    return {
      x: Number(element.getAttribute('data-pointer-x')),
      y: Number(element.getAttribute('data-pointer-y')),
      id: Number(element.getAttribute('data-pointer-id')),
      before: parseFloat(before),
      after: parseFloat(after),
      animating: element.getAttribute('data-motion-active') === 'true',
      active: element.getAttribute('data-grab-active') === '1',
    }
  })

  expect(acquired.active).toBe(true)

  return acquired
}

async function grabExpandingSheet(page: Page, start: () => Promise<void>) {
  // Arm before the input command can return late. Slow the approach from the
  // first running frame so a long frame is less likely to skip to overshoot.
  const sample = await sheetHandle(page).evaluateHandle((handle) => {
    const sheet = handle.closest('[data-testid="bottom-sheet"]')!
    const destination =
      handle.closest('[data-testid="sheet-frame"]')!.getBoundingClientRect().height * 0.1
    const result = { sheet, destination, y: 0 }

    function observe() {
      const animation = sheet.getAnimations().find((candidate) => candidate.playState === 'running')

      if (animation?.playbackRate === 1) {
        animation.playbackRate = 0.2
      }

      const y = parseFloat(getComputedStyle(sheet).insetBlockStart)

      if (
        animation &&
        y > destination &&
        y - destination < handle.getBoundingClientRect().height / 2
      ) {
        // Leave time for the mouse round trips while the spring keeps moving.
        animation.playbackRate = 0.02
        result.y = y
        return
      }

      requestAnimationFrame(observe)
    }

    requestAnimationFrame(observe)
    return result
  })

  await start()
  await page.waitForFunction(
    ({ sheet, y }) => parseFloat(getComputedStyle(sheet).insetBlockStart) < y,
    sample,
  )

  const point = await grab(page)
  const bounds = await sample.evaluate(({ destination, y }) => ({ destination, y }))

  expect(point.animating).toBe(true)
  expect(point.before).toBeLessThan(bounds.y)
  expect(point.before).toBeGreaterThan(bounds.destination)

  // Both reads surround pointerdown within one task. Only computed-style
  // serialization may round the position during handoff.
  expect(Math.abs(point.after - point.before)).toBeLessThan(0.01)

  return point
}

async function dragTo(page: Page, sheetY: number, acquired?: Awaited<ReturnType<typeof grab>>) {
  const point = acquired ?? (await grab(page))

  await page.mouse.move(point.x, point.y + sheetY - point.after, { steps: 4 })
  await page.waitForTimeout(150)
  await page.mouse.up()
}

test.describe('bottom sheet', () => {
  test('opens through navigation with a persistent half sheet and interactive background', async ({
    page,
  }) => {
    await page.goto(`${base}/toggle`)
    await page.getByRole('link', { name: 'Bottom sheet', exact: true }).click()
    await expectSnap(page, 1)

    const bounds = await geometry(page)

    expect(bounds.width).toBe(393)
    expect(bounds.height).toBe(852)
    await expect(sheetHandle(page)).toHaveCSS('block-size', '56px')

    await page.getByRole('button', { name: 'Save this route' }).click()

    await expect(page.getByRole('button', { name: 'Route saved' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    await expectSnap(page, 1)
  })

  test('keeps keyboard destinations synchronized after drag releases and repeated older commands', async ({
    page,
  }) => {
    const errors = await openSheet(page)
    const handle = sheetHandle(page)

    await handle.focus()

    for (const [key, snap] of [
      ['End', 2],
      ['ArrowDown', 1],
      ['Home', 0],
      ['ArrowUp', 1],
    ] as const) {
      await handle.press(key)
      await expectSnap(page, snap)
    }

    await handle.press('End')
    await expectSnap(page, 2)
    await dragTo(page, 750)
    await expectSnap(page, 0)
    await page.waitForTimeout(150)
    await expectSnap(page, 0)

    await handle.press('End')
    await expectSnap(page, 2)
    await dragTo(page, 430)
    await expectSnap(page, 1)
    await handle.press('ArrowDown')
    await expectSnap(page, 0)
    await expect(handle).toBeFocused()

    expect(errors).toEqual([])
  })

  test('retargets a running spring and suppresses sheet keys during direct manipulation', async ({
    page,
  }) => {
    await openSheet(page)

    const handle = sheetHandle(page)

    const motion = await handle.evaluateHandle((element) => {
      const sheet = element.closest('[data-testid="bottom-sheet"]')!
      const height = element.closest('[data-testid="sheet-frame"]')!.getBoundingClientRect().height
      const position = () => parseFloat(getComputedStyle(sheet).insetBlockStart)
      const running = () => sheet.getAnimations().find((a) => a.playState === 'running')
      const result = { moving: false, expandingAtHome: false, closing: false }
      let expansion: Animation | undefined
      let atHome: number | undefined

      function onKeyDown(event: Event) {
        if (event instanceof KeyboardEvent && event.key === 'Home' && event.isTrusted) {
          atHome = position()
          result.expandingAtHome =
            expansion !== undefined &&
            running() === expansion &&
            atHome > height * 0.1 &&
            atHome < height * 0.5
        }
      }

      function observe() {
        const animation = running()
        const y = position()

        if (animation && !expansion) {
          // Keep the spring moving through slow keyboard round trips.
          expansion = animation
          expansion.playbackRate = 0.02
        }

        if (!result.moving && expansion && y < height * 0.45) {
          result.moving = true
          element.addEventListener('keydown', onKeyDown, { capture: true, once: true })
        }

        if (
          atHome !== undefined &&
          animation &&
          animation !== expansion &&
          y > atHome &&
          y < height - 56
        ) {
          result.closing = true
          return
        }

        requestAnimationFrame(observe)
      }

      requestAnimationFrame(observe)
      return result
    })

    await handle.press('End')
    await expect(handle).toHaveAttribute('aria-valuenow', '2')
    await page.waitForFunction(({ moving }) => moving, motion)

    await handle.press('Home')
    expect(await motion.evaluate((result) => result.expandingAtHome)).toBe(true)
    await expectSnap(page, 0)
    expect(await motion.evaluate((result) => result.closing)).toBe(true)

    await handle.press('ArrowUp')
    await expectSnap(page, 1)

    const point = await grab(page)

    await page.mouse.move(point.x, point.y - 50)
    await handle.press('Home')
    await handle.press('End')
    await expect(handle).toHaveAttribute('aria-valuenow', '1')
    await page.waitForTimeout(150)
    await page.mouse.up()
    await expectSnap(page, 1)
  })

  for (const { title, fraction, snap } of [
    { title: 'nearest half after a stationary hold', fraction: 0.6, snap: 1 },
    { title: 'nearest closed after a stationary hold', fraction: 0.88, snap: 0 },
    { title: 'nearest expanded after a stationary hold', fraction: 0.2, snap: 2 },
  ]) {
    test(`selects ${title}`, async ({ page }) => {
      await openSheet(page)

      const bounds = await geometry(page)

      await dragTo(page, bounds.height * fraction)
      await expectSnap(page, snap)
    })
  }

  test('gives exact midpoint ties to the more open state and distinguishes adjacent positions', async ({
    page,
  }) => {
    await openSheet(page)

    // 327.5 × 710 is an exact responsive frame size. Its snap midpoints have
    // binary-exact .5/integer coordinates, avoiding synthetic-input rounding
    // masquerading as an exact tie in a different browser's PointerEvent.
    await page.getByTestId('sheet-frame').evaluate((element) => {
      element.style.inlineSize = '327.5px'
    })
    await expect.poll(async () => (await geometry(page)).height).toBe(710)
    await expectSnap(page, 1)

    for (const { position, snap } of [
      { position: 505.5, snap: 0 },
      { position: 504.5, snap: 1 },
      { position: 503.5, snap: 1 },
      { position: 214, snap: 1 },
      { position: 213, snap: 2 },
      { position: 212, snap: 2 },
    ]) {
      const handle = sheetHandle(page)

      await handle.press('Home')
      await expectSnap(page, 0)
      await handle.press('ArrowUp')
      await expectSnap(page, 1)

      const point = await grab(page)

      // Preserve native capture while supplying exact fractional terminal input.
      await handle.dispatchEvent('pointermove', {
        pointerId: point.id,
        clientX: point.x,
        clientY: point.y + position - point.after,
      })
      await page.waitForTimeout(150)
      await handle.dispatchEvent('pointerup', {
        pointerId: point.id,
        clientX: point.x,
        clientY: point.y + position - point.after,
      })
      await page.mouse.up()
      await expectSnap(page, snap)
    }
  })

  // With 200ms of projection, the final 100px adds 500px at 40ms and about
  // 286px at 70ms. Both speeds land well clear of the snap midpoints.
  for (const { interval, up, down } of [
    { interval: 16, up: 2, down: 0 },
    { interval: 40, up: 2, down: 0 },
    { interval: 70, up: 1, down: 1 },
  ]) {
    for (const [key, start, direction, snap] of [
      ['Home', 0, -1, up],
      ['End', 2, 1, down],
    ] as const) {
      test(`projects a release from ${names[start]} to ${names[snap]} with a ${interval}ms final move`, async ({
        page,
      }) => {
        await openSheet(page)
        await sheetHandle(page).press(key)
        await expectSnap(page, start)

        // Keep the input interval independent of parallel browser load.
        await setGestureTime(page, 1000)

        const point = await grab(page)

        await setGestureTime(page, 1010)
        await page.mouse.move(point.x, point.y + direction * 80)
        await setGestureTime(page, 1010 + interval)
        await page.mouse.move(point.x, point.y + direction * 180)
        await page.mouse.up()

        await expectSnap(page, snap)
      })
    }
  }

  test('allows unrestricted overdrag at both ends and returns to a snap', async ({ page }) => {
    await openSheet(page)

    for (const [destination, snap] of [
      [-80, 2],
      [900, 0],
    ] as const) {
      const point = await grab(page)
      const handle = sheetHandle(page)

      await handle.evaluate((element) => {
        element.addEventListener(
          'pointermove',
          (event) => {
            if (!(event instanceof PointerEvent)) {
              throw new Error('Expected pointer input')
            }

            element.setAttribute('data-move-y', String(event.clientY))
          },
          { once: true },
        )
      })
      await page.mouse.move(point.x, point.y + destination - point.after)

      // Native mouse backends may round requested fractional coordinates. Check
      // against the actual browser-delivered delta, with CSS subpixel tolerance.
      const expected = point.after + Number(await handle.getAttribute('data-move-y')) - point.y
      const actual = (await geometry(page)).sheetY

      expect(Math.abs(actual - expected)).toBeLessThan(0.75)
      expect(destination < 0 ? actual < 0 : actual > 852).toBe(true)

      await page.waitForTimeout(150)
      await page.mouse.up()
      await expectSnap(page, snap)
    }
  })

  test('anchors repeated spring regrabs and supports dragging in reverse', async ({ page }) => {
    await openSheet(page)
    await sheetHandle(page).press('Home')
    await expectSnap(page, 0)

    let point = await grabExpandingSheet(page, () => sheetHandle(page).press('End'))

    for (let attempt = 0; attempt < 2; attempt++) {
      const before = (await geometry(page)).sheetY

      await page.mouse.move(point.x, point.y + 70)

      expect(Math.abs((await geometry(page)).sheetY - before - 70)).toBeLessThan(0.75)

      await page.waitForTimeout(150)
      point = await grabExpandingSheet(page, () => page.mouse.up())
    }

    await dragTo(page, 760, point)
    await expectSnap(page, 0)
  })

  for (const cancellation of ['pointercancel', 'lostpointercapture']) {
    test(`returns to the interrupted destination after ${cancellation}`, async ({ page }) => {
      await openSheet(page)

      const handle = sheetHandle(page)

      await handle.press('Home')
      await expectSnap(page, 0)

      const point = await grabExpandingSheet(page, () => handle.press('End'))

      await page.mouse.move(point.x, point.y + 250)

      if (cancellation === 'lostpointercapture') {
        await handle.evaluate((element) => {
          element.releasePointerCapture(Number(element.getAttribute('data-pointer-id')))
        })
      } else {
        await handle.dispatchEvent('pointercancel', {
          pointerId: Number(await handle.getAttribute('data-pointer-id')),
        })
      }

      await page.mouse.up()
      await expectSnap(page, 2)
    })
  }

  test('scrolls content independently with mouse and keyboard and preserves visible handle focus', async ({
    page,
  }) => {
    await openSheet(page)

    const content = page.getByLabel('Places to explore')
    const handle = sheetHandle(page)

    await content.hover()
    await page.mouse.wheel(0, 400)
    await expect.poll(() => content.evaluate((element) => element.scrollTop)).toBeGreaterThan(100)
    await expectSnap(page, 1)

    await content.focus()
    await page.keyboard.press('End')
    await expect
      .poll(() =>
        content.evaluate(
          (element) => element.scrollTop + element.clientHeight >= element.scrollHeight - 1,
        ),
      )
      .toBe(true)
    await expectSnap(page, 1)
    await page.keyboard.press('Shift+Tab')
    await expect(handle).toBeFocused()
    await expect(handle).toHaveCSS('outline-style', 'solid')
    await expect(handle).toHaveCSS('outline-width', '3px')
  })

  test('scales the frame while retaining the 56px closed header', async ({ page }) => {
    await page.setViewportSize({ width: 500, height: 900 })
    await openSheet(page)

    const bounds = await geometry(page)

    expect(bounds.width).toBeLessThan(393)
    expect(Math.abs(bounds.height / bounds.width - 852 / 393)).toBeLessThan(0.001)

    await expectSnap(page, 1)
    await sheetHandle(page).press('Home')
    await expectSnap(page, 0)
    await expect(sheetHandle(page)).toHaveCSS('block-size', '56px')
    await page.getByRole('button', { name: 'Save this route' }).click()
    await expect(page.getByRole('button', { name: 'Route saved' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    await sheetHandle(page).press('End')
    await expectSnap(page, 2)
    await page.setViewportSize({ width: 400, height: 900 })
    await expectSnap(page, 2)
  })

  test('keeps direct manipulation responsive and animates releases with reduced motion', async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await openSheet(page)

    const point = await grab(page)
    const before = (await geometry(page)).sheetY

    await page.mouse.move(point.x, point.y - 250)

    expect(Math.abs((await geometry(page)).sheetY - before + 250)).toBeLessThan(0.75)

    async function expectAnimatedSnap(action: () => Promise<void>, snap: number) {
      // The spring can finish before Playwright returns from the input command.
      const observation = await page.getByTestId('bottom-sheet').evaluateHandle((sheet) => {
        const existing = sheet.getAnimations()
        const result = { animated: false, frame: requestAnimationFrame(sample) }

        function sample() {
          result.animated = sheet
            .getAnimations()
            .some(
              (animation) =>
                !existing.includes(animation) &&
                animation.playState === 'running' &&
                animation.effect instanceof KeyframeEffect &&
                animation.effect
                  .getKeyframes()
                  .some((frame) => 'top' in frame || 'insetBlockStart' in frame),
            )

          if (!result.animated) {
            result.frame = requestAnimationFrame(sample)
          }
        }

        return result
      })

      try {
        await action()
        await expectSnap(page, snap)

        expect(await observation.evaluate((result) => result.animated)).toBe(true)
      } finally {
        await observation.evaluate((result) => cancelAnimationFrame(result.frame))
        await observation.dispose()
      }
    }

    await expectAnimatedSnap(() => page.mouse.up(), 2)
    await expectAnimatedSnap(() => sheetHandle(page).press('Home'), 0)
  })

  test('prevents header drag text selection while preserving native content selection', async ({
    page,
  }) => {
    await openSheet(page)

    for (const [destination, snap] of [
      [180, 2],
      [750, 0],
    ] as const) {
      await dragTo(page, destination)
      await expectSnap(page, snap)

      expect(await page.evaluate(() => getSelection()?.toString())).toBe('')
    }

    await sheetHandle(page).press('End')
    await expectSnap(page, 2)
    await page.getByText('Make a little room for discovery.').dblclick()

    expect(await page.evaluate(() => getSelection()?.toString().length)).toBeGreaterThan(0)
  })

  test('keeps the handle focused for keyboard control after a pointer drag', async ({ page }) => {
    await openSheet(page)

    await dragTo(page, 180)
    await expectSnap(page, 2)

    await expect(sheetHandle(page)).toBeFocused()

    await page.keyboard.press('ArrowDown')

    await expectSnap(page, 1)
  })

  test('supports touch header dragging and native touch content scrolling', async ({
    page,
    context,
    browserName,
  }) => {
    test.skip(
      browserName !== 'chromium',
      'Native touch sequences require Chromium CDP; desktop mouse coverage runs in every browser',
    )
    await openSheet(page)

    const session = await context.newCDPSession(page)
    const box = (await sheetHandle(page).boundingBox())!
    const x = box.x + box.width / 2
    const y = box.y + 28

    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
    await session.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x, y: y - 250 }],
    })
    await page.waitForTimeout(150)
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await expectSnap(page, 2)

    const content = page.getByLabel('Places to explore')
    const contentBox = (await content.boundingBox())!
    const startY = contentBox.y + contentBox.height - 50

    await session.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x, y: startY }],
    })

    for (let step = 1; step <= 6; step++) {
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x, y: startY - step * 50 }],
      })
      await page.waitForTimeout(25)
    }

    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await expect.poll(() => content.evaluate((element) => element.scrollTop)).toBeGreaterThan(50)
    await expectSnap(page, 2)
    await session.detach()
  })
})
