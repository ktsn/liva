import { expect, test, type Locator, type Page } from '@playwright/test'
import { setGestureTime } from './gesture-time.ts'

declare global {
  interface Window {
    exitChecks: Promise<boolean[]>
    retained: Element
    teardown(): void
  }
}

const base = 'http://127.0.0.1:4180'

/** Release with CSS-pixel offsets from pointer-down and performance.now() times in milliseconds. */
async function releaseTimedSwipe(
  page: Page,
  face: Locator,
  moves: { time: number; offset: number }[],
  releaseTime: number,
) {
  const box = await face.boundingBox()

  if (!box) {
    throw new Error('Expected a visible swipe face')
  }

  await setGestureTime(page, 1000)

  await page.mouse.move(box.x + 30, box.y + 30)
  await page.mouse.down()

  for (const move of moves) {
    await setGestureTime(page, move.time)

    await page.mouse.move(box.x + 30 + move.offset, box.y + 30)
  }

  await setGestureTime(page, releaseTime)

  return releaseSwipe(page, face)
}

async function releaseSwipe(page: Page, face: Locator) {
  // The drag listener runs first. Pause its effect before a Playwright round trip
  // can outlast the spring or let a dismissed row disappear.
  await using release = await face.evaluateHandle((element) => {
    const state: { animation?: Animation } = {}

    element.addEventListener(
      'pointerup',
      () => {
        state.animation = element.getAnimations()[0]
        state.animation?.pause()
      },
      { once: true },
    )

    return state
  })

  await page.mouse.up()

  return await release.evaluate(({ animation }) => {
    if (!(animation?.effect instanceof KeyframeEffect)) {
      throw new Error('Expected release animation')
    }

    const frames = animation.effect.getKeyframes()

    return {
      start: parseFloat(String(frames[0].translate)),
      end: parseFloat(String(frames.at(-1)?.translate)),
    }
  })
}

test('swipe removes application data immediately and retains the exiting element', async ({
  page,
}) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(base + '/swipe')
  const card = page.getByTestId('swipe-1')
  await expect(card).toBeVisible()
  await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0)

  await using exit = await card.evaluateHandle((element) => {
    let dismissals = 0
    element.addEventListener('liva-dismiss', () => {
      dismissals++
    })

    // Observe Vue's update and hold the leave before Playwright can miss it.
    const released = new Promise<void>((resolve) => {
      element.addEventListener('pointerup', () => requestAnimationFrame(() => resolve()), {
        once: true,
      })
    }).then(() => {
      const effects = element.getAnimations({ subtree: true })

      for (const animation of effects) {
        animation.pause()
        animation.currentTime = Number(animation.effect?.getComputedTiming().duration) / 2
      }

      return {
        items: document.querySelector('[data-testid="item-count"]')?.textContent,
        connected: element.isConnected,
        effects: element.getAnimations().length,
        opacity: Number(getComputedStyle(element).opacity),
        content: element.textContent,
      }
    })

    return { element, released, dismissals: () => dismissals }
  })

  const box = (await card.boundingBox())!
  await page.mouse.move(box.x + 30, box.y + 30)
  await page.mouse.down()
  await page.mouse.move(box.x + 210, box.y + 30, { steps: 5 })
  await page.mouse.up()

  const midpoint = await exit.evaluate((state) => state.released)
  expect(midpoint.items).toBe('2 items')
  expect(midpoint.connected).toBe(true)
  expect(midpoint.effects).toBe(2)
  expect(midpoint.opacity).toBeGreaterThan(0)
  expect(midpoint.opacity).toBeLessThan(1)
  expect(midpoint.content).toContain('Item A')

  await exit.evaluate(({ element }) => {
    for (const animation of element.getAnimations({ subtree: true })) {
      animation.finish()
    }
  })

  await expect(card).toHaveCount(0)
  expect(await exit.evaluate((state) => state.dismissals())).toBe(1)
  await expect(page.getByTestId('swipe-2')).toBeVisible()
  expect(errors).toEqual([])
})

test('ancestor boundaries aggregate targets and nested motions after disposal', async ({
  page,
}) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(base + '/tests/presence.html')
  await expect(page.locator('#content')).toBeVisible()

  const ancestor = page.locator('#ancestor')
  await ancestor.evaluate(async (element) => {
    await Promise.all(
      element.getAnimations({ subtree: true }).map((animation) => animation.finished),
    )

    document.addEventListener('probe-unmounted', () => {
      // Record retention in the browser before Playwright can miss the end of the leave.
      window.exitChecks = Promise.all(
        ['#content', '#secondary', '#nested'].map(async (selector) => {
          const animations = element.querySelector(selector)?.getAnimations()
          if (animations?.length !== 1) {
            throw new Error(`Expected one exit animation on ${selector}`)
          }

          await animations[0].finished
          return element.isConnected
        }),
      )
    })
  })

  expect(
    await page.evaluate(() =>
      [...window.records].some((record) => record.label === 'nested Nested'),
    ),
  ).toBe(true)
  await page.locator('#toggle').click()

  expect(
    await page.evaluate(() =>
      [...window.records].some((record) => record.label === 'nested Nested'),
    ),
  ).toBe(false)

  expect(await page.evaluate(() => window.exitChecks)).toEqual([true, true, true])
  await expect(ancestor).toHaveCount(0)

  await page.locator('#toggle').click()
  await expect(page.locator('#content')).toBeVisible()
  await expect(page.locator('#content')).toHaveCSS('color', 'rgb(12, 34, 56)')
  expect(errors).toEqual([])
})

test('persisted ancestor transitions delay hiding and discard obsolete hides', async ({ page }) => {
  await page.goto(base + '/tests/presence.html')
  const element = page.locator('#show-ancestor')
  const target = page.locator('#visibility')
  const show = page.locator('#show')

  async function waitForEnter() {
    await target.evaluate(async (node) => {
      await Promise.all(node.getAnimations().map((animation) => animation.finished))
    })
    await expect(element).toBeVisible()
    await expect(target).toHaveCSS('opacity', '1')
  }

  async function startLeave() {
    // Hold the native leave before Playwright can miss it between clicks.
    const pending = await show.evaluateHandle((button) => {
      const paused = new Promise<void>((resolve) => {
        button.addEventListener('click', () => requestAnimationFrame(() => resolve()), {
          once: true,
        })
      }).then(() => {
        const leave = document.querySelector('#visibility')?.getAnimations()[0]
        const duration = leave?.effect?.getTiming().duration

        if (!leave || typeof duration !== 'number') {
          throw new Error('Expected a timed leave on #visibility')
        }

        leave.pause()
        leave.currentTime = duration / 2
        return leave
      })

      return { paused }
    })

    await show.click()
    const leave = await pending.evaluateHandle((state) => state.paused)

    await expect(element).toBeVisible()
    const opacity = await target.evaluate((node) => Number(getComputedStyle(node).opacity))
    expect(opacity).toBeGreaterThan(0)
    expect(opacity).toBeLessThan(1)

    return leave
  }

  await waitForEnter()

  const interrupted = await startLeave()
  const reversal = await show.evaluateHandle((button, leave) => {
    const state = { interrupted: false }

    button.addEventListener(
      'click',
      () => {
        state.interrupted = leave.playState === 'paused'
      },
      { capture: true, once: true },
    )

    return state
  }, interrupted)

  await show.click()

  expect(await reversal.jsonValue()).toEqual({ interrupted: true })
  expect(await interrupted.evaluate((leave) => leave.playState)).toBe('idle')
  await waitForEnter()

  const completed = await startLeave()
  expect(
    await element.evaluate(async (node, leave) => {
      leave.play()
      await leave.finished
      return getComputedStyle(node).display
    }, completed),
  ).not.toBe('none')
  await expect(element).toBeHidden()

  await show.click()
  await waitForEnter()
})

async function expectRetainedUntilLeaveEnds(button: Locator, targetSelector: string) {
  const pending = await button.evaluateHandle(async (node, selector) => {
    const element = document.querySelector(selector)

    if (!element) {
      throw new Error(`Missing leave target ${selector}`)
    }

    // A keyed row leaves through its child Motion root.
    const animations = () => element.getAnimations({ subtree: true })
    await Promise.all(animations().map((animation) => animation.finished))

    // Sample in the browser before Vue removes or hides the element after completion.
    const retained = new Promise<void>((resolve) => {
      node.addEventListener('click', () => requestAnimationFrame(() => resolve()), { once: true })
    }).then(async () => {
      const [leave] = animations()

      if (leave?.playState !== 'running') {
        throw new Error(`Expected a running leave on ${selector}`)
      }

      await leave.finished
      const matches = document.querySelectorAll(selector)
      return (
        matches.length === 1 &&
        matches[0] === element &&
        getComputedStyle(element).display !== 'none'
      )
    })

    return { retained }
  }, targetSelector)

  try {
    await button.click()
    expect(await pending.evaluate((state) => state.retained), targetSelector).toBe(true)
  } finally {
    await pending.dispose()
  }
}

test('conditional chains and ancestor keyed lists retain identity until completion', async ({
  page,
}) => {
  await page.goto(base + '/tests/presence.html')
  await expect(page.locator('#first')).toBeVisible()

  await expectRetainedUntilLeaveEnds(page.locator('#branch'), '#first')
  await expect(page.locator('#second')).toBeVisible()
  await expect(page.locator('#first')).toHaveCount(0)

  await page.locator('#branch').click()
  await expect(page.locator('#third')).toBeVisible()
  await expect(page.locator('#second')).toHaveCount(0)

  await page.locator('#row-2').evaluate((element) => Object.assign(window, { retained: element }))
  await expectRetainedUntilLeaveEnds(page.locator('#remove'), '#row-1')
  await expect(page.locator('#row-1')).toHaveCount(0)
  expect(await page.locator('#row-2').evaluate((element) => element === window.retained)).toBe(true)
})

async function holdLeaves(button: Locator, selectors: string[]) {
  await using pending = await button.evaluateHandle(async (node, targets) => {
    const elements = targets.map((selector) => {
      const element = document.querySelector(selector)

      if (!element) {
        throw new Error(`Missing leave target ${selector}`)
      }

      return element
    })

    await Promise.all(
      elements.flatMap((element) => element.getAnimations().map((animation) => animation.finished)),
    )

    // Pause in the browser before a Playwright round trip can outlast the leave.
    const leaves = new Promise<void>((resolve) => {
      node.addEventListener('click', () => requestAnimationFrame(() => resolve()), { once: true })
    }).then(() => {
      const effects = elements.flatMap((element) => {
        const animations = element.getAnimations()

        if (!animations.length || animations.some((effect) => effect.playState !== 'running')) {
          throw new Error(`Expected a running leave on #${element.id}`)
        }

        return animations
      })

      for (const effect of effects) {
        effect.pause()
      }

      return {
        elements,
        effects,
        active: () =>
          elements.every((element) => element.isConnected) &&
          effects.every((effect) => effect.playState === 'paused'),
        cancelled: () => effects.every((effect) => effect.playState === 'idle'),
      }
    })

    return { leaves }
  }, selectors)

  await button.click()
  return await pending.evaluateHandle((state) => state.leaves)
}

async function clickDuringLeave(toggle: Locator, leaves: Awaited<ReturnType<typeof holdLeaves>>) {
  await using active = await toggle.evaluateHandle((button, effects) => {
    const state = { active: false }

    button.addEventListener(
      'click',
      () => {
        state.active = effects.active()
      },
      { capture: true, once: true },
    )

    return state
  }, leaves)

  await toggle.click()

  expect(await active.jsonValue()).toEqual({ active: true })
}

test('parent teardown cancels running sessions and releases every animation', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(base + '/tests/presence.html')
  await expect(page.locator('#content')).toBeVisible()

  await using leaves = await holdLeaves(page.locator('#toggle'), [
    '#content',
    '#secondary',
    '#nested',
    '#direct',
  ])
  const active = await leaves.evaluate((effects) => {
    const running = effects.active()
    window.teardown()
    return running
  })

  expect(active).toBe(true)
  await expect(page.locator('#app')).toBeEmpty()
  expect(await leaves.evaluate((effects) => effects.cancelled())).toBe(true)
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0)
  expect(await page.evaluate(() => window.records.size)).toBe(0)
  expect(errors).toEqual([])
})

test('short swipes preserve data, outside interaction closes, and repeated removals clean up', async ({
  page,
}) => {
  await page.goto(base + '/swipe')
  const card = page.getByTestId('swipe-1')
  await expect(card).toBeVisible()
  const face = card.getByTestId('swipe-face')
  const box = (await card.boundingBox())!

  await setGestureTime(page, 1000)
  await page.mouse.move(box.x + 30, box.y + 30)
  await page.mouse.down()
  await setGestureTime(page, 1010)
  await page.mouse.move(box.x + 100, box.y + 30)
  await setGestureTime(page, 1110)
  await page.mouse.up()

  await expect(face).toHaveCSS('translate', '96px')
  await expect(page.getByTestId('item-count')).toHaveText('3 items')

  await page.getByRole('heading', { name: 'Swipe actions' }).click()
  await expect(face).toHaveCSS('translate', '0px')

  await page.evaluate(() => {
    document
      .querySelectorAll<HTMLButtonElement>('[data-testid="swipe-face"] button')
      .forEach((button) => button.click())
  })

  await expect(page.getByTestId('item-count')).toHaveText('0 items')
  await expect(page.locator('li[data-testid^="swipe-"]')).toHaveCount(0)
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0)
})

test('swipe rows retain independent snap state and animate opening and outside closure continuously', async ({
  page,
}) => {
  await page.goto(base + '/swipe')
  const first = page.getByTestId('swipe-1')
  const second = page.getByTestId('swipe-2')
  await expect(first).toBeVisible()
  await page.waitForFunction(() => document.getAnimations().length === 0)
  const firstBox = (await first.boundingBox())!
  const firstFace = first.getByTestId('swipe-face')

  async function checkSpring(minimum: number) {
    const sample = await firstFace.evaluate((element) => {
      const animation = element.getAnimations()[0]

      if (animation?.playState !== 'paused') {
        throw new Error('Expected a paused swipe spring')
      }

      animation.currentTime = 40
      const position = parseFloat(getComputedStyle(element).translate)
      const height = element.getBoundingClientRect().height
      animation.finish()

      return { position, height }
    })

    expect(sample.position).toBeGreaterThan(minimum)
    expect(sample.position).toBeLessThan(96)
    expect(sample.height).toBeCloseTo(firstBox.height)
  }

  await releaseTimedSwipe(page, firstFace, [{ time: 1010, offset: 70 }], 1110)
  await checkSpring(70)

  await expect
    .poll(() => firstFace.evaluate((element) => parseFloat(getComputedStyle(element).translate)))
    .toBe(96)

  const secondBox = (await second.boundingBox())!
  await page.mouse.move(secondBox.x + 30, secondBox.y + 30)

  await firstFace.evaluate((element) => {
    // Let Vue flush the outside change from pointerdown before pausing the first row.
    document.addEventListener(
      'pointerdown',
      () => queueMicrotask(() => element.getAnimations()[0]?.pause()),
      { once: true },
    )
  })

  await setGestureTime(page, 1200)
  await page.mouse.down()
  await setGestureTime(page, 1210)
  await page.mouse.move(secondBox.x + 100, secondBox.y + 30)

  await checkSpring(0)

  await setGestureTime(page, 1310)
  await page.mouse.up()

  await expect
    .poll(() => firstFace.evaluate((element) => parseFloat(getComputedStyle(element).translate)))
    .toBe(0)
  await expect
    .poll(() =>
      second
        .getByTestId('swipe-face')
        .evaluate((element) => parseFloat(getComputedStyle(element).translate)),
    )
    .toBe(96)
  await expect(page.getByTestId('item-count')).toHaveText('3 items')
})

for (const sample of [
  {
    name: 'short flick below the dismissal threshold',
    moves: [{ time: 1010, offset: 5 }],
    releaseTime: 1020,
    destination: 96,
  },
  {
    name: 'short flick beyond the dismissal threshold',
    moves: [{ time: 1010, offset: 20 }],
    releaseTime: 1020,
    destination: 500,
  },
  {
    name: 'stationary release',
    moves: [{ time: 1010, offset: 20 }],
    releaseTime: 1100,
    destination: 0,
  },
  {
    name: 'projection below the opening threshold',
    moves: [{ time: 1040, offset: 7 }],
    releaseTime: 1050,
    destination: 0,
  },
  {
    name: 'projection at the opening threshold',
    moves: [{ time: 1040, offset: 8 }],
    releaseTime: 1050,
    destination: 96,
  },
  {
    name: 'projection at the dismissal threshold',
    moves: [{ time: 1040, offset: 20 }],
    releaseTime: 1050,
    destination: 96,
  },
  {
    name: 'projection above the dismissal threshold',
    moves: [{ time: 1040, offset: 21 }],
    releaseTime: 1050,
    destination: 500,
  },
  {
    name: 'stationary release beyond the dismissal threshold',
    moves: [{ time: 1010, offset: 121 }],
    releaseTime: 1100,
    destination: 500,
  },
  {
    name: 'long swipe reversed before release',
    moves: [
      { time: 1010, offset: 140 },
      { time: 1020, offset: 130 },
    ],
    releaseTime: 1030,
    destination: 0,
  },
]) {
  test(`swipe uses input history for ${sample.name}`, async ({ page }) => {
    await page.goto(base + '/swipe')
    const card = page.getByTestId('swipe-1')
    await expect(card).toBeVisible()
    await page.waitForFunction(() => document.getAnimations().length === 0)
    const face = card.getByTestId('swipe-face')

    const handoff = await releaseTimedSwipe(page, face, sample.moves, sample.releaseTime)

    // Every case has at least one move; the last input is the handoff position.
    expect(handoff).toEqual({ start: sample.moves.at(-1)!.offset, end: sample.destination })

    const dismissed = sample.destination === 500
    await expect(page.getByTestId('item-count')).toHaveText(dismissed ? '2 items' : '3 items')

    if (dismissed) {
      await card.evaluate((element) => {
        for (const animation of element.getAnimations({ subtree: true })) {
          animation.finish()
        }
      })

      await expect(card).toHaveCount(0)
    }
  })
}

test('swipe regrabs a moving spring without jumping and releases in the reverse direction', async ({
  page,
}) => {
  await page.goto(base + '/swipe')
  const face = page.getByTestId('swipe-1').getByTestId('swipe-face')
  await expect(face).toBeVisible()
  await page.waitForFunction(() => document.getAnimations().length === 0)

  const opening = await releaseTimedSwipe(page, face, [{ time: 1010, offset: 5 }], 1020)

  expect(opening).toEqual({ start: 5, end: 96 })

  const displayed = await face.evaluate((element) => {
    const animation = element.getAnimations()[0]

    if (!animation) {
      throw new Error('Expected opening spring')
    }

    animation.currentTime = 40
    return parseFloat(getComputedStyle(element).translate)
  })

  expect(displayed).toBeGreaterThan(opening.start)
  expect(displayed).toBeLessThan(opening.end)

  const movingBox = (await face.boundingBox())!

  await setGestureTime(page, 2000)

  await page.mouse.move(movingBox.x + 30, movingBox.y + 30)
  await page.mouse.down()

  expect(await face.evaluate((element) => parseFloat(getComputedStyle(element).translate))).toBe(
    displayed,
  )

  await setGestureTime(page, 2010)
  await page.mouse.move(movingBox.x + 20, movingBox.y + 30)

  const reversed = await face.evaluate((element) => parseFloat(getComputedStyle(element).translate))

  expect(reversed).toBeCloseTo(displayed - 10, 4)

  await setGestureTime(page, 2020)
  const closing = await releaseSwipe(page, face)

  expect(closing).toEqual({ start: reversed, end: 0 })
})

test('direct target loops, conditionals, visibility and Motion-root removal share lifecycle semantics', async ({
  page,
}) => {
  await page.goto(base + '/tests/presence.html')
  await expect(page.locator('#repeated-1')).toHaveCSS('opacity', '0.8')
  await expect(page.locator('#repeated-2')).toHaveCSS('opacity', '0.8')

  await expectRetainedUntilLeaveEnds(page.locator('#remove'), '#repeated-1')
  await expect(page.locator('#repeated-1')).toHaveCount(0)
  await expect(page.locator('#repeated-2')).toHaveCSS('opacity', '0.8')

  await expectRetainedUntilLeaveEnds(page.locator('#toggle'), '#direct')
  await expect(page.locator('#direct')).toHaveCount(0)

  await expectRetainedUntilLeaveEnds(page.locator('#show'), '#direct-visibility')
  await expect(page.locator('#direct-visibility')).toBeHidden()
  await expect(page.locator('#direct-visibility')).toHaveCSS('display', 'none')

  await expectRetainedUntilLeaveEnds(page.locator('#root-toggle'), '#motion-root')
  await expect(page.locator('#motion-root')).toHaveCount(0)
})

test('destroying a nested boundary cancels its existing exit instead of transferring it', async ({
  page,
}) => {
  await page.goto(base + '/tests/presence.html')
  await expect(page.locator('#nested')).toBeVisible()

  await using child = await holdLeaves(page.locator('#inner-toggle'), ['#nested'])
  const toggle = page.locator('#toggle')
  await clickDuringLeave(toggle, child)

  expect(await child.evaluate((effects) => effects.cancelled())).toBe(true)
  await expect(page.locator('#ancestor')).toHaveCount(0)
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0)
})

test('recreating the same conditional branch during leave preserves the new DOM', async ({
  page,
}) => {
  await page.goto(base + '/tests/presence.html')
  await expect(page.locator('#content')).toBeVisible()
  const toggle = page.locator('#toggle')
  await using leaves = await holdLeaves(toggle, ['#content', '#secondary', '#nested', '#direct'])
  await clickDuringLeave(toggle, leaves)

  await using replacement = await leaves.evaluateHandle(async ({ elements, effects }) => {
    const content = Array.from(document.querySelectorAll('#content')).find(
      (element) => element !== elements[0],
    )

    if (!content) {
      throw new Error('Expected new content during leave')
    }

    for (const effect of effects) {
      effect.play()
    }

    await Promise.all(effects.map((effect) => effect.finished))
    return content
  })

  await expect(page.locator('#ancestor')).toHaveCount(1)
  await expect(page.locator('#content')).toHaveCSS('opacity', '1')
  expect(
    await replacement.evaluate((element) => element === document.querySelector('#content')),
  ).toBe(true)
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0)
})

test('enter initializes before paint and cancelled WAAPI leave still completes removal', async ({
  page,
}) => {
  await page.goto(base + '/tests/presence.html')
  await expect(page.locator('#content')).toBeVisible()
  await expect(page.locator('#content')).toHaveCSS('opacity', '1')
  await page.locator('#toggle').click()
  await expect(page.locator('#content')).toHaveCount(0)

  const initial = await page.evaluate(async () => {
    document.querySelector<HTMLButtonElement>('#toggle')!.click()
    await Promise.resolve()
    const element = document.querySelector('#content')!
    const effect = element.getAnimations()[0].effect

    if (!(effect instanceof KeyframeEffect)) {
      throw new Error('Expected keyframes')
    }

    return {
      initial: effect.getKeyframes()[0].opacity,
      displayed: getComputedStyle(element).opacity,
    }
  })

  expect(initial.initial).toBe('0')
  expect(Number(initial.displayed)).toBeLessThan(0.3)
  await expect(page.locator('#content')).toHaveCSS('opacity', '1')

  await using leaves = await holdLeaves(page.locator('#toggle'), ['#secondary'])
  await leaves.evaluate(({ active, effects, cancelled }) => {
    if (!active()) {
      throw new Error('Expected an active secondary leave')
    }

    for (const effect of effects) {
      effect.cancel()
    }

    if (!cancelled()) {
      throw new Error('Expected the secondary leave to be cancelled')
    }
  })

  await expect(page.locator('#ancestor')).toHaveCount(0)
})

test('reduced motion completes lifecycle barriers without lingering effects', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto(base + '/swipe')
  const card = page.getByTestId('swipe-1')
  const dismiss = card.getByRole('button', { name: 'Dismiss', exact: true })

  await using leaves = await holdLeaves(dismiss, [
    '[data-testid="swipe-1"]',
    '[data-testid="swipe-1"] [data-testid="swipe-face"]',
  ])

  expect(await leaves.evaluate((state) => state.active())).toBe(true)
  await expect(page.getByTestId('item-count')).toHaveText('2 items')

  const retained = await leaves.evaluate(({ elements, effects }) =>
    Promise.all(
      effects.map(async (effect) => {
        effect.play()
        await effect.finished
        return elements.every((element) => element.isConnected)
      }),
    ),
  )

  expect(retained).toEqual([true, true, true])
  await expect(card).toHaveCount(0)
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0)
})

test('reset restores only removed cards and preserves remaining elements', async ({ page }) => {
  await page.goto(base + '/swipe')
  await expect(page.locator('li[data-testid^="swipe-"]')).toHaveCount(3)
  await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0)

  const reset = page.getByRole('button', { name: 'Reset cards' })
  await using cards = await reset.evaluateHandle((button) => {
    const [original, ...survivors] = document.querySelectorAll('li[data-testid^="swipe-"]')

    // The old row may still be leaving when Reset is clicked.
    const restored = new Promise<void>((resolve) => {
      button.addEventListener('click', () => requestAnimationFrame(() => resolve()), { once: true })
    }).then(() => {
      const element = document.querySelector('[data-testid="swipe-1"]')

      if (!element || element === original) {
        throw new Error('Expected a restored swipe card')
      }

      const entering = element.getAnimations().some(({ effect }) => {
        if (!(effect instanceof KeyframeEffect)) {
          return false
        }

        const frames = effect.getKeyframes()
        return frames[0]?.opacity === '0' && frames.at(-1)?.opacity === '1'
      })

      return {
        entering,
        retained:
          survivors.length === 2 &&
          survivors.every(
            (card, index) =>
              card === document.querySelector(`[data-testid="swipe-${index + 2}"]`) &&
              card.getAnimations().length === 0,
          ),
      }
    })

    return { restored }
  })

  await page.getByTestId('swipe-1').getByRole('button', { name: 'Dismiss' }).click()
  await expect(page.getByTestId('item-count')).toHaveText('2 items')
  await reset.click()

  await expect(page.locator('li[data-testid^="swipe-"]')).toHaveCount(3)
  await expect(page.getByTestId('item-count')).toHaveText('3 items')
  expect(await cards.evaluate((state) => state.restored)).toEqual({
    entering: true,
    retained: true,
  })

  await expect(page.getByTestId('swipe-1')).toHaveCSS('opacity', '1')
  await reset.click()
  await expect(page.locator('li[data-testid^="swipe-"]')).toHaveCount(3)
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0)
})

test('presence metadata preserves parameter objects with colliding names on updates', async ({
  page,
}) => {
  await page.goto(base + '/tests/presence.html')
  const manual = page.locator('#manual-binding')
  const parameters = page.locator('#parameter-binding')

  await expect(manual).toHaveCSS('opacity', '1')
  await expect(parameters).toHaveCSS('opacity', '1')
  await page.locator('#binding-update').click()

  await expect(manual).toHaveCSS('opacity', '0.4')
  await expect(parameters).toHaveCSS('opacity', '0.3')
  expect(await page.evaluate(() => window.diagnostics)).toEqual([])
})
