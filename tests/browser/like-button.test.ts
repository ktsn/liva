import { expect, test, type Locator, type Page } from '@playwright/test'

const base = 'http://127.0.0.1:4180'

async function openLikeDemo(page: Page) {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') {
      errors.push(message.text())
    }
  })

  await page.goto(`${base}/like-button`)

  return errors
}

async function pressAndExpectLiked(page: Page, key: string, liked: boolean) {
  await page.keyboard.press(key)

  await expect(page.getByRole('button', { name: 'Like', exact: true })).toHaveAttribute(
    'aria-pressed',
    String(liked),
  )
}

// Capture the effects before the input round trip can outlast the celebration.
async function expectCelebration(
  button: Locator,
  activate: () => Promise<void>,
  interrupt = false,
) {
  const celebration = await button.evaluateHandle((element) => {
    const started = new Promise<Animation[]>((resolve) => {
      const observer = new MutationObserver(() => {
        observer.disconnect()
        const animations = element.getAnimations({ subtree: true })

        // Hold the spark peak so even a delayed Enter interrupts visible motion.
        for (const animation of animations) {
          animation.pause()
          animation.currentTime = 550 * 0.15
        }

        resolve(animations)
      })

      observer.observe(element, { attributeFilter: ['aria-pressed'] })
    })

    return { started }
  })

  await activate()
  await expect(button).toHaveAttribute('aria-pressed', 'true')

  const animations = await celebration.evaluateHandle(({ started }) => started)
  const completion = await animations.evaluateHandle((effects) => ({
    outcomes: Promise.allSettled(effects.map((effect) => effect.finished)),
  }))

  expect(
    await button
      .getByTestId('spark')
      .first()
      .evaluate((spark) => Number(getComputedStyle(spark).opacity)),
  ).toBeGreaterThan(0)
  expect(
    await button.getByTestId('heart').evaluate((heart) => Number(getComputedStyle(heart).scale)),
  ).toBeGreaterThan(1)

  if (interrupt) {
    await pressAndExpectLiked(button.page(), 'Enter', false)
  } else {
    await animations.evaluate((effects) => {
      for (const effect of effects) {
        effect.play()
      }
    })
  }

  const results = await completion.evaluate(async ({ outcomes }) =>
    (await outcomes).map((result) =>
      result.status === 'fulfilled' ? 'finished' : result.reason.name,
    ),
  )
  expect(results.length).toBeGreaterThan(0)
  for (const outcome of results) {
    expect(outcome).toBe(interrupt ? 'AbortError' : 'finished')
  }

  await expect
    .poll(() => button.evaluate((element) => element.getAnimations({ subtree: true }).length))
    .toBe(0)
}

test.describe('like button', () => {
  test('keeps liked presentation after its entry celebration ends', async ({ page }) => {
    const errors = await openLikeDemo(page)

    const button = page.getByRole('button', { name: 'Like', exact: true })
    const heart = button.getByTestId('heart')
    const particles = button.getByTestId('spark')

    await expect(button).toHaveAttribute('aria-pressed', 'false')

    await expectCelebration(button, () => button.click())

    await expect(heart).toHaveCSS('scale', '1')
    await expect(heart).toHaveCSS('color', 'rgb(213, 75, 112)')
    await expect(button).toHaveAttribute('aria-pressed', 'true')

    for (const particle of await particles.all()) {
      await expect(particle).toHaveCSS('opacity', '0')
    }

    expect(errors).toEqual([])
  })

  test('can interrupt and retrigger the celebration through native activation', async ({
    page,
  }) => {
    const errors = await openLikeDemo(page)

    const button = page.getByRole('button', { name: 'Like', exact: true })

    await button.focus()

    const pressSpace = () => page.keyboard.press('Space')
    await expectCelebration(button, pressSpace, true)
    await expectCelebration(button, pressSpace)

    await expect(button.getByTestId('heart')).toHaveCSS('color', 'rgb(213, 75, 112)')

    await pressAndExpectLiked(page, 'Space', false)

    await expect(button.getByTestId('heart')).toHaveCSS('color', 'rgb(123, 137, 129)')

    await expect
      .poll(() => button.evaluate((element) => element.getAnimations({ subtree: true }).length))
      .toBe(0)
    await expect(button.getByTestId('spark').first()).toHaveCSS('opacity', '0')
    expect(errors).toEqual([])
  })
})
